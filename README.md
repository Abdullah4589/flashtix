# FlashTix

**FlashTix** is a high-concurrency concert and arena ticketing web application built with **Fastify**, **PostgreSQL**, **Redis**, **BullMQ**, **Stripe Webhooks**, and a zero-dependency **Vanilla ES2022** interactive storefront.

It is engineered to prevent double-booking under thundering-herd flash-sale traffic while providing a complete end-to-end user experience: interactive arena seat selection, 10-minute timed seat holds, cryptographic QR ticket passes, gate verification, organizer event creation, and a built-in concurrency rush simulator.

---

## Architecture & Design Decisions

Every major technical choice in FlashTix was made to balance **strict zero-oversell correctness**, **low-latency concurrency**, and **zero-friction local operability**:

### 1. Two-Layer Concurrency Control (Redis Lock + PostgreSQL Optimistic Locking)
- **Fast Gate in Redis (`src/lib/redisLock.ts`)**: Before touching PostgreSQL, `POST /api/reservations` acquires an atomic per-seat lock via `SET lock:seat:<seatId> <userId> EX 600 NX`. Contending requests for the same seat fail fast with `409 Conflict` without exhausting database connections.
- **Atomic Ownership Release via Lua**: Releasing a lock uses a Lua script (`GET` + `DEL` only if `ARGV[1]` matches the lock owner) so one buyer or timeout sweeper can never accidentally delete another buyer's active lock.
- **Database Source of Truth (`src/modules/reservations/reservations.service.ts`)**: Even if Redis state were lost or bypassed, the PostgreSQL transaction executes:
  ```sql
  UPDATE seats
  SET status = 'RESERVED', version = version + 1
  WHERE id = $1 AND status = 'AVAILABLE'
  RETURNING id
  ```
  If `rowCount === 0`, the transaction rolls back and releases the Redis lock. This guarantees **zero overselling** at the database layer.

### 2. Idempotent Reservations & Payment Confirmation
- **Client Retry Safety (`Idempotency-Key`)**: `POST /api/reservations` requires an `Idempotency-Key` header (persisted as `UNIQUE` on `reservations`). Retrying a timed-out request returns `200 OK` with the original reservation instead of creating duplicate holds or failing with a false conflict.
- **Stripe Webhook Verification (`src/modules/webhooks/`)**: `POST /api/webhooks/stripe` parses raw JSON buffers to verify `stripe-signature` headers via `stripe.webhooks.constructEvent`, transitions `PENDING` reservations to `CONFIRMED` and seats to `BOOKED`, and handles duplicate webhook deliveries idempotently (`confirmed` vs `already_confirmed`).
- **Storefront Direct Confirmation (`src/modules/storefront/`)**: `POST /api/reservations/:reservationId/confirm` allows users in the web UI to confirm active holds directly (verifying ownership and expiration timestamp), while `POST /api/reservations/:reservationId/cancel` releases holds back to `AVAILABLE` immediately.

### 3. Background Expiration Sweeper & Ticket Fulfillment
- **Hold Expiration Sweeper (`src/workers/expirationSweeper.ts`)**: Runs on a 30-second interval (and on-demand via `POST /api/maintenance/sweep` or when fetching user reservations) to transition overdue `PENDING` reservations (`expires_at < NOW()`) to `EXPIRED`, restore seats to `AVAILABLE`, and clean up their Redis locks.
- **Deterministic Ticket Fulfillment (`src/workers/ticketWorker.ts`)**: Confirmed bookings enqueue a fulfillment job (`jobId: ticket-<reservationId>` for deduplication) that generates a deterministic SHA-256 signed payload:
  ```text
  flashtix://ticket/<reservationId>?sig=<sha256>
  ```
  In **live** mode, jobs run through **BullMQ** with exponential backoff (`attempts: 3`). In **embedded** local mode, `createInMemoryTicketQueue()` executes the same fulfillment logic in-process without requiring an external Redis TCP broker.

### 4. Dual-Mode Infrastructure (`live` vs `embedded`)
- **Automatic Environment Detection (`tests/helpers/testInfra.ts` & `scripts/localServer.ts`)**: On startup, FlashTix probes `DATABASE_URL` and `REDIS_URL`. When PostgreSQL 16 and Redis 7 are running (e.g., via `docker-compose.yml`), it runs in `live` mode. When they are unavailable, it seamlessly boots in `embedded` mode using **`@electric-sql/pglite`** (in-process WebAssembly PostgreSQL) and **`ioredis-mock`**.
- **PGlite Serialization & SQL Compatibility**: An `AsyncMutex` wrapper serializes PGlite queries cleanly across concurrent async callers, and storefront SQL queries avoid trailing semicolons and use `length(row_label) ASC, row_label ASC, seat_number ASC` so identical queries run in both PostgreSQL 16 and PGlite.
- **Resilient Local Port Binding**: `scripts/localServer.ts` retries up to 5 sequential ports if `PORT` is already in use (`EADDRINUSE`, unless `STRICT_PORT` is set).

### 5. Zero-Dependency Storefront & Allowlisted Static Serving
- **No Frontend Build Step or External CDNs**: `public/index.html`, `public/styles.css`, and `public/app.js` are pure HTML/CSS/Vanilla ES2022 JavaScript with deterministic inline SVG QR matrices. Everything works 100% offline and adds zero extra npm dependencies.
- **Allowlisted Static Routes (`src/app.ts`)**: Instead of a wildcard static-file plugin, `src/app.ts` explicitly serves `/`, `/index.html`, `/styles.css`, `/app.js`, and `/favicon.svg` via `node:fs/promises`, preventing path traversal while keeping the API's JSON descriptor available on `GET /` when `Accept: application/json` is sent.
- **Backwards-Compatible API Surface**: `GET /api/events/:eventId/seats` continues to return only `AVAILABLE` seats for existing load tests and consumers, while `GET /api/events/:eventId/seatmap` returns the full section grid (`AVAILABLE`, `RESERVED`, `BOOKED`) for the interactive arena UI.

---

## Project Structure

```text
flashtix/
├── public/                        # Zero-dependency Vanilla ES2022 web application
│   ├── index.html                 # 4-view UI shell (Explore, My Tickets, Rush Lab, Organizer)
│   ├── styles.css                 # Responsive dark-mode arena & ticket pass styling
│   └── app.js                     # Client state, live MM:SS hold timers, SVG QR generator
├── src/
│   ├── app.ts                     # Fastify app factory, route registration, allowlisted UI serving
│   ├── config.ts                  # Typed environment configuration
│   ├── server.ts                  # Production server entrypoint
│   ├── db/
│   │   ├── pool.ts                # PostgreSQL connection pool
│   │   ├── redis.ts               # ioredis client
│   │   ├── schema.sql             # events, seats, reservations tables & partial indexes
│   │   └── seed.ts                # 5,000-seat Neon Horizon World Tour generator
│   ├── lib/
│   │   └── redisLock.ts           # Atomic NX lock acquisition & Lua ownership-checked release
│   ├── modules/
│   │   ├── reservations/          # Core seat reservation & availability endpoints
│   │   ├── storefront/            # Event detail, seatmap, confirm/cancel, QR verify, rush lab
│   │   └── webhooks/              # Stripe webhook signature verification & fulfillment trigger
│   └── workers/
│       ├── expirationSweeper.ts   # Reclaims expired PENDING holds and frees seats/locks
│       └── ticketWorker.ts        # BullMQ + in-memory ticket fulfillment & SHA-256 QR payloads
├── scripts/
│   ├── localServer.ts             # Local dev/demo runner (embedded PGlite or live PG/Redis)
│   └── runBenchmark.ts            # k6 flash-sale load test runner + SQL verification
├── load-tests/
│   └── flash_sale.js              # k6 50-VU concurrency spike script
├── tests/
│   ├── helpers/testInfra.ts       # Live vs embedded PG/Redis test harness
│   ├── seed.test.ts               # Schema & 5,000-seat seed unit tests
│   ├── concurrency.test.ts        # 50-contender atomic reservation & lock ownership tests
│   ├── webhook.test.ts            # Idempotent Stripe webhook & expiration sweeper tests
│   └── storefront.test.ts         # Full storefront UI, booking, QR verify & rush lab tests
├── docker-compose.yml             # PostgreSQL 16 + Redis 7 services
└── .env.example                   # Environment variable template
```

---

## API Reference

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/` | Serves `public/index.html` for browsers (`Accept: text/html`) or JSON service metadata |
| `GET` | `/health` | PostgreSQL and Redis connectivity check |
| `GET` | `/api/events` | Lists all events with live `availableSeats`, `reservedSeats`, `bookedSeats`, `totalSeats` |
| `GET` | `/api/events/:eventId` | Event details + per-section pricing and availability breakdown |
| `GET` | `/api/events/:eventId/seats` | Lists `AVAILABLE` seats for an event |
| `GET` | `/api/events/:eventId/seatmap?section=...` | Full section seat grid (`AVAILABLE`, `RESERVED`, `BOOKED`) |
| `POST` | `/api/events` | Creates a new event and batch-inserts its seat inventory |
| `POST` | `/api/reservations` | Acquires Redis lock + reserves seat (`Idempotency-Key` required) |
| `GET` | `/api/users/:userId/reservations` | Lists user holds, confirmed passes (with `qrPayload`), and past reservations |
| `POST` | `/api/reservations/:reservationId/confirm` | Confirms a `PENDING` hold, books the seat, and triggers ticket fulfillment |
| `POST` | `/api/reservations/:reservationId/cancel` | Cancels a `PENDING` hold and releases the seat & Redis lock |
| `GET` | `/api/tickets/verify?payload=...` | Cryptographically verifies a `flashtix://ticket/...` QR payload |
| `POST` | `/api/events/:eventId/simulate-rush` | Fires `N` concurrent buyers at one seat and verifies zero oversell |
| `POST` | `/api/maintenance/sweep` | Manually triggers the expired-hold sweeper |
| `POST` | `/api/webhooks/stripe` | Verifies Stripe `checkout.session.completed` webhooks and fulfills tickets |

---

## Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Run Immediately (Zero External Services Required)
Starts the full web app using embedded PGlite + `ioredis-mock`, seeds 3 showcase events, and serves the UI:
```bash
npm run start:local
```
Open **http://localhost:3000** in your browser.

### 3. Run with Live PostgreSQL & Redis (Docker)
```bash
cp .env.example .env
# Edit .env with your local database/Stripe values
docker compose up -d
npm run build
npm run db:seed
npm start
```

---

## Verification & Testing

Run TypeScript type-checking, production build, and all 4 integration/unit test suites:

```bash
npm run typecheck
npm run build
npm test
```

Run the k6 flash-sale benchmark (requires [k6](https://k6.io/)):
```bash
npm run bench:flash-sale
```

---

## Strengths, Weaknesses & Future Work

### Strengths
- **Zero-Oversell Guarantees:** Combines fast atomic Redis `SET ... NX EX` seat locks (`src/lib/redisLock.ts`) with Lua ownership-checked release and PostgreSQL optimistic-locking `UPDATE ... WHERE status = 'AVAILABLE'` transactions, ensuring no double-bookings even under heavy contention.
- **Idempotent Request & Webhook Handling:** Uses client-supplied `Idempotency-Key` headers on `POST /api/reservations` and `COALESCE` / `PENDING`-guarded updates on Stripe `checkout.session.completed` webhooks so network retries never create duplicate holds or fulfillment jobs.
- **Zero-Friction Local Execution:** Automatically falls back from live PostgreSQL + Redis to embedded `@electric-sql/pglite` + `ioredis-mock` (`createInMemoryTicketQueue()`), allowing the full UI, workers, and all 4 test suites to run without Docker or external services.
- **Lean, Self-Contained Storefront:** The Vanilla ES2022 frontend (`public/`) requires no bundler or external CDN, works offline, renders deterministic SVG QR passes, and is served through an explicit allowlist in `src/app.ts` to avoid path traversal.

### Weaknesses & Current Limitations
- **Demo Session Identity (No Real Auth):** Buyer sessions currently rely on a client-generated UUID stored in `localStorage` (`flashtix_user_id`), and `POST /api/reservations/:reservationId/confirm` allows direct confirmation without a live Stripe Checkout redirect or JWT authentication.
- **Single-Seat Reservations & Polling Updates:** Reservations are placed one seat at a time, and seatmap updates rely on user actions or periodic refreshes rather than real-time push updates across concurrent browsers.
- **Simulated Fulfillment & Ephemeral Embedded Storage:** `ticketWorker.ts` logs simulated email delivery to stdout rather than sending real SMTP/API emails, and embedded mode (`PGlite`) stores data in memory, resetting on server restart.
- **Single-Node Redis Lock & Visual QR Encoding:** `redisLock.ts` targets a single Redis instance (not Redlock across a cluster), and the frontend QR matrix is a deterministic visual hash of `qrPayload` rather than a full ISO/IEC 18004 scannable QR encoder.

### What Can Be Done Next
1. **Authentication & Role-Based Access Control:** Add JWT/session authentication (e.g., OAuth or email magic links) to protect user reservations, restrict `POST /api/events` and `/api/maintenance/sweep` to organizer roles, and bind gate verification to staff accounts.
2. **Real-Time Seatmap Updates (WebSockets / SSE):** Broadcast seat status transitions (`AVAILABLE` ↔ `RESERVED` ↔ `BOOKED`) over Fastify WebSockets or Server-Sent Events so multiple buyers viewing the same section see holds appear and expire in real time.
3. **End-to-End Stripe Checkout Session Flow:** Add a `POST /api/checkout` endpoint that creates real `stripe.checkout.sessions.create()` sessions with `metadata.reservationId`, redirecting buyers to Stripe Checkout and relying exclusively on signed webhooks for confirmation in production.
4. **Multi-Seat Cart & Atomic Group Holds:** Support reserving multiple seats (e.g., adjacent seats) in a single atomic transaction with all-or-nothing lock rollback.
5. **Production Email & Standards-Compliant QR Codes:** Integrate an email provider (Resend, SendGrid, or SES) inside `processTicketFulfillmentJob` and encode `flashtix://ticket/...` payloads as standard scannable QR codes.
6. **Observability & CI/CD:** Add structured Prometheus metrics (lock contention rate, reservation latency, sweeper throughput), rate limiting (`@fastify/rate-limit`), and a GitHub Actions workflow running `npm run typecheck`, `npm run build`, and `npm test` on every PR.
