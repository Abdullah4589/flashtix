CREATE TABLE IF NOT EXISTS events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(255) NOT NULL,
  venue VARCHAR(255) NOT NULL,
  event_date TIMESTAMPTZ NOT NULL,
  total_seats INT NOT NULL CHECK (total_seats >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  section VARCHAR(32) NOT NULL,
  row_label VARCHAR(32) NOT NULL,
  seat_number INT NOT NULL CHECK (seat_number > 0),
  price_cents INT NOT NULL CHECK (price_cents >= 0),
  status VARCHAR(16) NOT NULL DEFAULT 'AVAILABLE'
    CHECK (status IN ('AVAILABLE', 'RESERVED', 'BOOKED')),
  version INT NOT NULL DEFAULT 1,
  UNIQUE (event_id, section, row_label, seat_number)
);

CREATE TABLE IF NOT EXISTS reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  seat_id UUID NOT NULL REFERENCES seats(id) ON DELETE CASCADE,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  stripe_session_id VARCHAR(255) UNIQUE,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'CONFIRMED', 'EXPIRED', 'FAILED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seats_event_status
  ON seats (event_id, status);

CREATE INDEX IF NOT EXISTS idx_reservations_expires_at
  ON reservations (expires_at)
  WHERE status = 'PENDING';
