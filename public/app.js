// FlashTix — Interactive Storefront & Concurrency Console (Pure Vanilla ES2022)

const STORAGE_USER_KEY = 'flashtix_user_id';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VENUE_PRESETS = {
  club: [
    { section: 'VIP', rows: 3, seatsPerRow: 15, priceCents: 16000 },
    { section: 'MAIN', rows: 6, seatsPerRow: 20, priceCents: 9500 },
  ],
  theater: [
    { section: 'VIP', rows: 4, seatsPerRow: 20, priceCents: 19000 },
    { section: 'ORCH', rows: 10, seatsPerRow: 25, priceCents: 13000 },
    { section: 'BALC', rows: 8, seatsPerRow: 25, priceCents: 7500 },
  ],
  arena: [
    { section: 'FLOOR', rows: 6, seatsPerRow: 25, priceCents: 22000 },
    { section: 'LOWER', rows: 12, seatsPerRow: 30, priceCents: 14000 },
    { section: 'UPPER', rows: 12, seatsPerRow: 30, priceCents: 8000 },
  ],
};

const state = {
  userId: '',
  activeView: 'explore',
  events: [],
  selectedEventId: null,
  selectedEventDetail: null,
  selectedSection: null,
  seatmapSeats: [],
  seatFilter: 'all',
  reservations: [],
  rushEventId: null,
  rushSeats: [],
  pendingSeatActions: new Set(),
  expiryRefreshInFlight: false,
  confirmAllInFlight: false,
  rushInFlight: false,
  timerIntervalId: null,
  healthIntervalId: null,
};

// ---------------------------------------------------------------------------
// DOM & Formatting Utilities
// ---------------------------------------------------------------------------

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generateUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function loadOrCreateUserId() {
  try {
    const stored = window.localStorage.getItem(STORAGE_USER_KEY);
    if (stored && UUID_REGEX.test(stored)) {
      return stored;
    }
  } catch {
    // localStorage may be unavailable in restricted contexts
  }
  const fresh = generateUuid();
  persistUserId(fresh);
  return fresh;
}

function persistUserId(userId) {
  try {
    window.localStorage.setItem(STORAGE_USER_KEY, userId);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function formatCurrency(cents) {
  const amount = Number(cents || 0) / 100;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

function formatDateTime(isoString) {
  if (!isoString) return 'TBD';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function formatRemainingMs(ms) {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function buildFutureDateTimeLocal(daysAhead = 14) {
  const target = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  target.setHours(20, 0, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(target.getHours())}:${pad(target.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Toast Notifications
// ---------------------------------------------------------------------------

function showToast(message, type = 'info', durationMs = 4000) {
  const container = $('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  const safeType = type === 'success' || type === 'error' ? type : 'info';
  toast.className = `toast toast-${safeType}`;
  toast.setAttribute('role', 'status');
  toast.textContent = message;

  container.appendChild(toast);

  window.setTimeout(() => {
    toast.classList.add('toast-leaving');
    window.setTimeout(() => {
      toast.remove();
    }, 220);
  }, durationMs);
}

// ---------------------------------------------------------------------------
// API Client
// ---------------------------------------------------------------------------

async function apiRequest(url, options = {}) {
  const headers = {
    Accept: 'application/json',
    ...(options.headers || {}),
  };

  let body = options.body;
  if (body !== undefined && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }

  const response = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body,
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }

  if (!response.ok) {
    const err = new Error(
      (data && (data.message || data.error)) || `Request failed (${response.status})`
    );
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}

// ---------------------------------------------------------------------------
// Deterministic 21x21 SVG QR Matrix Generator
// ---------------------------------------------------------------------------

function hashStringFnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function createQrSvg(payload) {
  const size = 21;
  const grid = Array.from({ length: size }, () => Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => Array(size).fill(false));

  const placeFinder = (originR, originC) => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = originR + r;
        const cc = originC + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        reserved[rr][cc] = true;
        if (r === -1 || r === 7 || c === -1 || c === 7) {
          grid[rr][cc] = false;
        } else if (
          r === 0 ||
          r === 6 ||
          c === 0 ||
          c === 6 ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4)
        ) {
          grid[rr][cc] = true;
        } else {
          grid[rr][cc] = false;
        }
      }
    }
  };

  // Three standard corner finder patterns
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns along row 6 and column 6
  for (let i = 8; i < size - 8; i += 1) {
    reserved[6][i] = true;
    grid[6][i] = i % 2 === 0;
    reserved[i][6] = true;
    grid[i][6] = i % 2 === 0;
  }

  // Dark alignment module near bottom-left finder
  reserved[size - 8][8] = true;
  grid[size - 8][8] = true;

  // Deterministic PRNG seeded from payload
  let seed = hashStringFnv1a(String(payload || 'FLASHTIX')) || 0x9e3779b9;
  const nextBit = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % 2 === 0;
  };

  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!reserved[r][c]) {
        grid[r][c] = nextBit();
      }
    }
  }

  const rects = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (grid[r][c]) {
        rects.push(`<rect x="${c}" y="${r}" width="1" height="1" fill="#0f172a"/>`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 23 23" width="120" height="120" shape-rendering="crispEdges" role="img" aria-label="Ticket QR Code"><rect x="-1" y="-1" width="23" height="23" fill="#ffffff"/>${rects.join('')}</svg>`;
}

// ---------------------------------------------------------------------------
// View & Session Management
// ---------------------------------------------------------------------------

function updateSessionBadge() {
  const badge = $('session-user-badge');
  if (!badge) return;
  badge.textContent = `Buyer ${state.userId.slice(0, 8)}`;
  badge.title = `Active Buyer Session ID: ${state.userId}`;
  badge.dataset.userId = state.userId;
}

function switchView(viewName) {
  const validViews = ['explore', 'tickets', 'rush', 'organizer'];
  if (!validViews.includes(viewName)) return;

  state.activeView = viewName;

  for (const name of validViews) {
    const tab = $(`tab-${name}`);
    const panel = $(`view-${name}`);
    const isActive = name === viewName;

    if (tab) {
      tab.classList.toggle('active', isActive);
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
    }
    if (panel) {
      panel.classList.toggle('active-view', isActive);
      panel.hidden = !isActive;
    }
  }

  if (viewName === 'tickets') {
    void loadUserReservations();
  } else if (viewName === 'rush') {
    syncRushEventSelect();
    void loadRushSeatsForSelectedEvent();
  }
}

// ---------------------------------------------------------------------------
// Health Check
// ---------------------------------------------------------------------------

async function checkHealth() {
  const badge = $('health-badge');
  if (!badge) return;

  try {
    const health = await apiRequest('/health');
    const pgOk = Boolean(health && health.postgres);
    const redisOk = Boolean(health && health.redis);
    const allOk = health && health.status === 'ok' && pgOk && redisOk;

    badge.dataset.status = allOk ? 'ok' : 'degraded';
    badge.classList.toggle('health-ok', allOk);
    badge.classList.toggle('health-degraded', !allOk);
    badge.textContent = allOk
      ? 'Live · PG + Redis'
      : `Degraded · PG:${pgOk ? 'ok' : 'down'} Redis:${redisOk ? 'ok' : 'down'}`;
  } catch {
    badge.dataset.status = 'error';
    badge.classList.remove('health-ok');
    badge.classList.add('health-degraded');
    badge.textContent = 'API Offline';
  }
}

// ---------------------------------------------------------------------------
// Events & Explore View
// ---------------------------------------------------------------------------

async function loadEvents({ preserveSelection = true } = {}) {
  const data = await apiRequest('/api/events');
  state.events = Array.isArray(data && data.events) ? data.events : [];

  if (
    !preserveSelection ||
    !state.selectedEventId ||
    !state.events.some((ev) => ev.id === state.selectedEventId)
  ) {
    state.selectedEventId = state.events.length > 0 ? state.events[0].id : null;
  }

  renderEventsGrid();
  syncRushEventSelect();

  if (state.selectedEventId) {
    await loadEventDetailAndSeatmap(state.selectedEventId, {
      keepSection: preserveSelection,
    });
  } else {
    renderEmptyEventSelection();
  }
}

function renderEventsGrid() {
  const grid = $('events-grid');
  if (!grid) return;

  if (state.events.length === 0) {
    grid.innerHTML =
      '<div class="empty-state">No events scheduled yet. Create one in the Organizer console.</div>';
    return;
  }

  grid.innerHTML = state.events
    .map((ev) => {
      const isSelected = ev.id === state.selectedEventId;
      const total = Number(ev.totalSeats || 0);
      const available = Number(ev.availableSeats || 0);
      const availPct = total > 0 ? Math.round((available / total) * 100) : 0;

      return `
        <button
          type="button"
          class="event-card${isSelected ? ' selected' : ''}"
          data-event-id="${escapeHtml(ev.id)}"
          aria-pressed="${isSelected ? 'true' : 'false'}"
        >
          <div class="event-card-top">
            <h3 class="event-card-title">${escapeHtml(ev.title)}</h3>
            <span class="event-card-availability">${escapeHtml(available)} / ${escapeHtml(total)} open</span>
          </div>
          <p class="event-card-venue">${escapeHtml(ev.venue)}</p>
          <p class="event-card-date">${escapeHtml(formatDateTime(ev.eventDate))}</p>
          <div class="availability-bar" aria-hidden="true">
            <div class="availability-bar-fill" style="width: ${availPct}%"></div>
          </div>
          <div class="event-card-meta">
            <span>${availPct}% available</span>
            <span>${escapeHtml(ev.bookedSeats || 0)} booked</span>
          </div>
        </button>
      `;
    })
    .join('');
}

function renderEmptyEventSelection() {
  const header = $('selected-event-header');
  if (header) {
    header.innerHTML = '<div class="empty-state">Select an event to explore seats.</div>';
  }
  const setStat = (id, val) => {
    const el = $(id);
    if (el) el.textContent = String(val);
  };
  setStat('stat-available', 0);
  setStat('stat-reserved', 0);
  setStat('stat-booked', 0);
  setStat('stat-total', 0);

  const tabs = $('section-tabs');
  if (tabs) tabs.innerHTML = '';

  const map = $('seatmap-container');
  if (map) map.innerHTML = '<div class="empty-state">No seatmap loaded.</div>';
}

async function selectEvent(eventId) {
  if (!eventId) return;
  state.selectedEventId = eventId;
  state.selectedSection = null;
  renderEventsGrid();
  syncRushEventSelect();
  await loadEventDetailAndSeatmap(eventId, { keepSection: false });
}

async function loadEventDetailAndSeatmap(eventId, { keepSection = true } = {}) {
  const detail = await apiRequest(`/api/events/${encodeURIComponent(eventId)}`);
  state.selectedEventDetail = detail;

  const ev = detail && detail.event ? detail.event : null;
  const sections = Array.isArray(detail && detail.sections) ? detail.sections : [];

  renderSelectedEventHeader(ev);
  renderEventStats(ev);

  if (
    !keepSection ||
    !state.selectedSection ||
    !sections.some((s) => s.section === state.selectedSection)
  ) {
    state.selectedSection = sections.length > 0 ? sections[0].section : null;
  }

  renderSectionTabs(sections);

  if (state.selectedSection) {
    await loadSeatmap(eventId, state.selectedSection);
  } else {
    state.seatmapSeats = [];
    renderSeatmap();
  }
}

function renderSelectedEventHeader(ev) {
  const header = $('selected-event-header');
  if (!header) return;
  if (!ev) {
    header.innerHTML = '<div class="empty-state">Event details unavailable.</div>';
    return;
  }

  header.innerHTML = `
    <div class="selected-event-info">
      <h2 class="selected-event-title">${escapeHtml(ev.title)}</h2>
      <p class="selected-event-subtitle">
        <span>${escapeHtml(ev.venue)}</span>
        <span aria-hidden="true">·</span>
        <span>${escapeHtml(formatDateTime(ev.eventDate))}</span>
      </p>
    </div>
  `;
}

function renderEventStats(ev) {
  const setStat = (id, val) => {
    const el = $(id);
    if (el) el.textContent = String(val ?? 0);
  };
  if (!ev) {
    setStat('stat-available', 0);
    setStat('stat-reserved', 0);
    setStat('stat-booked', 0);
    setStat('stat-total', 0);
    return;
  }
  setStat('stat-available', ev.availableSeats ?? 0);
  setStat('stat-reserved', ev.reservedSeats ?? 0);
  setStat('stat-booked', ev.bookedSeats ?? 0);
  setStat('stat-total', ev.totalSeats ?? 0);
}

function renderSectionTabs(sections) {
  const container = $('section-tabs');
  if (!container) return;

  if (!sections || sections.length === 0) {
    container.innerHTML = '<div class="empty-state">No sections configured.</div>';
    return;
  }

  container.innerHTML = sections
    .map((sec) => {
      const isActive = sec.section === state.selectedSection;
      return `
        <button
          type="button"
          class="section-tab${isActive ? ' active' : ''}"
          data-section="${escapeHtml(sec.section)}"
          aria-pressed="${isActive ? 'true' : 'false'}"
        >
          <span class="section-tab-name">${escapeHtml(sec.section)}</span>
          <span class="section-tab-price">${escapeHtml(formatCurrency(sec.priceCents))}</span>
          <span class="section-tab-count">${escapeHtml(sec.availableSeats)}/${escapeHtml(sec.totalSeats)}</span>
        </button>
      `;
    })
    .join('');
}

async function loadSeatmap(eventId, section) {
  const query = section ? `?section=${encodeURIComponent(section)}` : '';
  const data = await apiRequest(
    `/api/events/${encodeURIComponent(eventId)}/seatmap${query}`
  );
  state.seatmapSeats = Array.isArray(data && data.seats) ? data.seats : [];
  if (data && data.section) {
    state.selectedSection = data.section;
  }
  renderSeatmap();

  // Keep rush seat dropdown in sync when viewing the same event
  const rushEventSelect = $('rush-event-select');
  if (!rushEventSelect || rushEventSelect.value === eventId || !rushEventSelect.value) {
    state.rushSeats = state.seatmapSeats;
    populateRushSeatSelect(state.seatmapSeats);
  }
}

function getMyPendingSeatIds() {
  const set = new Set();
  for (const res of state.reservations) {
    if (res.status === 'PENDING' && res.seatId) {
      set.add(res.seatId);
    }
  }
  return set;
}

function renderSeatmap() {
  const container = $('seatmap-container');
  if (!container) return;

  const myPendingSeats = getMyPendingSeatIds();
  const filterMode = state.seatFilter;

  const filteredSeats =
    filterMode === 'available'
      ? state.seatmapSeats.filter((s) => s.status === 'AVAILABLE')
      : state.seatmapSeats;

  if (filteredSeats.length === 0) {
    container.innerHTML =
      filterMode === 'available'
        ? '<div class="empty-state">No available seats remaining in this section.</div>'
        : '<div class="empty-state">No seats found in this section.</div>';
    return;
  }

  // Group seats by rowLabel while preserving backend sort order
  const rowMap = new Map();
  for (const seat of filteredSeats) {
    const label = seat.rowLabel || '?';
    if (!rowMap.has(label)) {
      rowMap.set(label, []);
    }
    rowMap.get(label).push(seat);
  }

  const rowsHtml = [];
  for (const [rowLabel, seats] of rowMap.entries()) {
    const seatsHtml = seats
      .map((seat) => {
        const isMine = myPendingSeats.has(seat.id);
        let statusClass = 'seat-booked';
        let statusLabel = 'Booked';
        let disabled = true;

        if (isMine) {
          statusClass = 'seat-mine';
          statusLabel = 'Held by You';
          disabled = false;
        } else if (seat.status === 'AVAILABLE') {
          statusClass = 'seat-available';
          statusLabel = 'Available';
          disabled = false;
        } else if (seat.status === 'RESERVED') {
          statusClass = 'seat-reserved';
          statusLabel = 'Held by Another Buyer';
          disabled = true;
        }

        const price = formatCurrency(seat.priceCents);
        const tooltip = `${seat.section} · Row ${rowLabel} Seat ${seat.seatNumber} · ${price} · ${statusLabel}`;

        return `
          <button
            type="button"
            class="seat-btn ${statusClass}"
            data-seat-id="${escapeHtml(seat.id)}"
            data-seat-status="${escapeHtml(isMine ? 'MINE' : seat.status)}"
            title="${escapeHtml(tooltip)}"
            aria-label="${escapeHtml(tooltip)}"
            ${disabled ? 'disabled' : ''}
          >${escapeHtml(seat.seatNumber)}</button>
        `;
      })
      .join('');

    rowsHtml.push(`
      <div class="seat-row">
        <span class="seat-row-label" aria-hidden="true">${escapeHtml(rowLabel)}</span>
        <div class="seat-row-seats">${seatsHtml}</div>
      </div>
    `);
  }

  container.innerHTML = rowsHtml.join('');
}

// ---------------------------------------------------------------------------
// Seat Reservation, Confirm & Cancel
// ---------------------------------------------------------------------------

async function reserveSeat(seatId) {
  if (!seatId || state.pendingSeatActions.has(seatId)) return;
  state.pendingSeatActions.add(seatId);

  try {
    await apiRequest('/api/reservations', {
      method: 'POST',
      headers: {
        'Idempotency-Key': generateUuid(),
      },
      body: {
        seatId,
        userId: state.userId,
      },
    });
    showToast('Seat held! Complete confirmation before the timer expires.', 'success');
  } catch (err) {
    if (err && err.status === 409) {
      showToast(err.message || 'Seat was just taken by another buyer.', 'error');
    } else {
      showToast((err && err.message) || 'Unable to hold seat.', 'error');
    }
  } finally {
    state.pendingSeatActions.delete(seatId);
    await refreshExploreAndHolds();
  }
}

async function handleBestAvailable() {
  const best = state.seatmapSeats.find((seat) => seat.status === 'AVAILABLE');
  if (!best) {
    showToast('No available seats left in this section.', 'info');
    return;
  }
  await reserveSeat(best.id);
}

async function confirmReservation(reservationId, { silent = false } = {}) {
  if (!reservationId) return { ok: false };
  try {
    const res = await apiRequest(
      `/api/reservations/${encodeURIComponent(reservationId)}/confirm`,
      {
        method: 'POST',
        body: { userId: state.userId },
      }
    );
    if (!silent) {
      showToast('Ticket confirmed! Digital pass added to My Tickets.', 'success');
    }
    return { ok: true, data: res };
  } catch (err) {
    if (!silent) {
      showToast((err && err.message) || 'Failed to confirm reservation.', 'error');
    }
    return { ok: false, error: err };
  }
}

async function cancelReservation(reservationId) {
  if (!reservationId) return;
  try {
    await apiRequest(
      `/api/reservations/${encodeURIComponent(reservationId)}/cancel`,
      {
        method: 'POST',
        body: { userId: state.userId },
      }
    );
    showToast('Seat hold released back to inventory.', 'info');
  } catch (err) {
    showToast((err && err.message) || 'Failed to release hold.', 'error');
  } finally {
    await refreshExploreAndHolds();
  }
}

async function handleConfirmAll() {
  if (state.confirmAllInFlight) return;
  const activeHolds = state.reservations.filter((r) => r.status === 'PENDING');
  if (activeHolds.length === 0) {
    showToast('No active holds to confirm.', 'info');
    return;
  }

  state.confirmAllInFlight = true;
  const btn = $('btn-confirm-all');
  if (btn) btn.disabled = true;

  try {
    let confirmed = 0;
    let failed = 0;
    for (const hold of activeHolds) {
      const result = await confirmReservation(hold.id, { silent: true });
      if (result.ok) {
        confirmed += 1;
      } else {
        failed += 1;
      }
    }

    await refreshExploreAndHolds();

    if (confirmed > 0 && failed === 0) {
      showToast(
        `Confirmed ${confirmed} ticket${confirmed === 1 ? '' : 's'}! Opening My Tickets.`,
        'success'
      );
      switchView('tickets');
    } else if (confirmed > 0) {
      showToast(
        `Confirmed ${confirmed} ticket(s); ${failed} could not be confirmed.`,
        'info'
      );
    } else {
      showToast('Could not confirm active holds (they may have expired).', 'error');
    }
  } finally {
    state.confirmAllInFlight = false;
    renderHoldCart();
  }
}

async function refreshExploreAndHolds() {
  await loadUserReservations();
  const tasks = [];
  if (state.selectedEventId) {
    tasks.push(
      loadEventDetailAndSeatmap(state.selectedEventId, { keepSection: true })
    );
  }
  tasks.push(
    apiRequest('/api/events').then((data) => {
      state.events = Array.isArray(data && data.events) ? data.events : [];
      renderEventsGrid();
      syncRushEventSelect();
    })
  );
  await Promise.allSettled(tasks);
}

// ---------------------------------------------------------------------------
// User Reservations, Hold Cart & Tickets View
// ---------------------------------------------------------------------------

async function loadUserReservations() {
  try {
    const data = await apiRequest(
      `/api/users/${encodeURIComponent(state.userId)}/reservations`
    );
    state.reservations = Array.isArray(data && data.reservations)
      ? data.reservations
      : [];
  } catch (err) {
    showToast((err && err.message) || 'Failed to load your reservations.', 'error');
    state.reservations = [];
  }

  updateTicketsCountBadge();
  renderHoldCart();
  renderTicketsView();
  renderSeatmap();
}

function updateTicketsCountBadge() {
  const badge = $('tickets-count-badge');
  if (!badge) return;
  const confirmedCount = state.reservations.filter(
    (r) => r.status === 'CONFIRMED'
  ).length;
  badge.textContent = String(confirmedCount);
}

function renderHoldCart() {
  const listEl = $('active-holds-list');
  const subtotalEl = $('cart-subtotal');
  const confirmAllBtn = $('btn-confirm-all');

  const activeHolds = state.reservations.filter((r) => r.status === 'PENDING');
  const subtotalCents = activeHolds.reduce(
    (sum, r) => sum + Number((r.seat && r.seat.priceCents) || 0),
    0
  );

  if (subtotalEl) {
    subtotalEl.textContent = formatCurrency(subtotalCents);
  }
  if (confirmAllBtn) {
    confirmAllBtn.disabled = activeHolds.length === 0 || state.confirmAllInFlight;
  }
  if (!listEl) return;

  if (activeHolds.length === 0) {
    listEl.innerHTML =
      '<div class="empty-state">No active seat holds. Click any available seat on the map to hold it.</div>';
    return;
  }

  listEl.innerHTML = activeHolds
    .map((res) => {
      const evTitle = (res.event && res.event.title) || 'Event';
      const sec = (res.seat && res.seat.section) || '-';
      const row = (res.seat && res.seat.rowLabel) || '-';
      const num = (res.seat && res.seat.seatNumber) || '-';
      const price = formatCurrency(res.seat && res.seat.priceCents);
      const remainingMs = Date.parse(res.expiresAt) - Date.now();

      return `
        <div class="hold-item" data-reservation-id="${escapeHtml(res.id)}">
          <div class="hold-item-header">
            <strong class="hold-item-seat">${escapeHtml(sec)} · Row ${escapeHtml(row)} Seat ${escapeHtml(num)}</strong>
            <span
              class="hold-timer${remainingMs <= 60000 ? ' urgent' : ''}"
              data-expires-at="${escapeHtml(res.expiresAt)}"
            >${escapeHtml(formatRemainingMs(remainingMs))}</span>
          </div>
          <div class="hold-item-meta">
            <span>${escapeHtml(evTitle)}</span>
            <span class="hold-item-price">${escapeHtml(price)}</span>
          </div>
          <div class="hold-item-actions">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-action="confirm-hold"
              data-reservation-id="${escapeHtml(res.id)}"
            >Confirm</button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              data-action="cancel-hold"
              data-reservation-id="${escapeHtml(res.id)}"
            >Release</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function tickHoldTimers() {
  const listEl = $('active-holds-list');
  if (!listEl) return;

  const timers = listEl.querySelectorAll('.hold-timer[data-expires-at]');
  if (timers.length === 0) return;

  let expiredDetected = false;
  const now = Date.now();

  for (const el of timers) {
    const expiresAt = el.dataset.expiresAt;
    const ms = Date.parse(expiresAt) - now;
    el.textContent = formatRemainingMs(ms);
    el.classList.toggle('urgent', ms <= 60000);
    if (ms <= 0) {
      expiredDetected = true;
    }
  }

  if (expiredDetected && !state.expiryRefreshInFlight) {
    state.expiryRefreshInFlight = true;
    void refreshExploreAndHolds().finally(() => {
      state.expiryRefreshInFlight = false;
    });
  }
}

function renderTicketsView() {
  const grid = $('confirmed-tickets-grid');
  const pastList = $('past-reservations-list');

  const confirmed = state.reservations.filter((r) => r.status === 'CONFIRMED');
  const past = state.reservations.filter(
    (r) => r.status !== 'CONFIRMED' && r.status !== 'PENDING'
  );

  if (grid) {
    if (confirmed.length === 0) {
      grid.innerHTML =
        '<div class="empty-state">No confirmed tickets yet. Reserve and confirm seats in Explore Events.</div>';
    } else {
      grid.innerHTML = confirmed
        .map((ticket) => {
          const ev = ticket.event || {};
          const seat = ticket.seat || {};
          const payload = ticket.qrPayload || '';
          const qrSvg = createQrSvg(payload);

          return `
            <article class="ticket-pass" data-reservation-id="${escapeHtml(ticket.id)}">
              <div class="ticket-pass-main">
                <div class="ticket-pass-badge">CONFIRMED PASS</div>
                <h3 class="ticket-pass-title">${escapeHtml(ev.title || 'FlashTix Event')}</h3>
                <p class="ticket-pass-venue">${escapeHtml(ev.venue || '')}</p>
                <p class="ticket-pass-date">${escapeHtml(formatDateTime(ev.eventDate))}</p>
                <div class="ticket-pass-seat-grid">
                  <div>
                    <span class="ticket-label">Section</span>
                    <strong>${escapeHtml(seat.section || '-')}</strong>
                  </div>
                  <div>
                    <span class="ticket-label">Row</span>
                    <strong>${escapeHtml(seat.rowLabel || '-')}</strong>
                  </div>
                  <div>
                    <span class="ticket-label">Seat</span>
                    <strong>${escapeHtml(seat.seatNumber || '-')}</strong>
                  </div>
                  <div>
                    <span class="ticket-label">Price</span>
                    <strong>${escapeHtml(formatCurrency(seat.priceCents))}</strong>
                  </div>
                </div>
              </div>
              <div class="ticket-pass-stub">
                <div class="ticket-qr-box">${qrSvg}</div>
                <code class="ticket-qr-payload" title="${escapeHtml(payload)}">${escapeHtml(payload)}</code>
                <div class="ticket-pass-actions">
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-action="copy-payload"
                    data-payload="${escapeHtml(payload)}"
                  >Copy Payload</button>
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    data-action="verify-at-gate"
                    data-payload="${escapeHtml(payload)}"
                  >Verify at Gate</button>
                </div>
              </div>
            </article>
          `;
        })
        .join('');
    }
  }

  if (pastList) {
    if (past.length === 0) {
      pastList.innerHTML =
        '<div class="empty-state">No expired or cancelled reservations.</div>';
    } else {
      pastList.innerHTML = past
        .map((res) => {
          const ev = res.event || {};
          const seat = res.seat || {};
          return `
            <div class="past-reservation-item">
              <div>
                <strong>${escapeHtml(ev.title || 'Event')}</strong>
                <span class="past-reservation-seat">
                  ${escapeHtml(seat.section || '-')} · Row ${escapeHtml(seat.rowLabel || '-')} Seat ${escapeHtml(seat.seatNumber || '-')}
                </span>
              </div>
              <div class="past-reservation-meta">
                <span class="status-pill status-${escapeHtml(String(res.status || '').toLowerCase())}">${escapeHtml(res.status)}</span>
                <span>${escapeHtml(formatDateTime(res.createdAt))}</span>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }
}

async function copyTextToClipboard(text) {
  if (!text) return;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
    showToast('QR payload copied to clipboard.', 'success');
  } catch {
    showToast('Could not copy to clipboard.', 'error');
  }
}

// ---------------------------------------------------------------------------
// Concurrency Rush Lab
// ---------------------------------------------------------------------------

function syncRushEventSelect() {
  const select = $('rush-event-select');
  if (!select) return;

  const previous = select.value || state.rushEventId || state.selectedEventId;

  if (state.events.length === 0) {
    select.innerHTML = '<option value="">No events available</option>';
    state.rushEventId = null;
    populateRushSeatSelect([]);
    return;
  }

  select.innerHTML = state.events
    .map(
      (ev) =>
        `<option value="${escapeHtml(ev.id)}">${escapeHtml(ev.title)} (${escapeHtml(ev.availableSeats)} open)</option>`
    )
    .join('');

  const match = state.events.find((ev) => ev.id === previous);
  const chosenId = match ? match.id : state.events[0].id;
  select.value = chosenId;
  state.rushEventId = chosenId;
}

function populateRushSeatSelect(seats) {
  const select = $('rush-seat-select');
  if (!select) return;

  const prevValue = select.value;
  const available = Array.isArray(seats)
    ? seats.filter((s) => s.status === 'AVAILABLE')
    : [];

  const options = ['<option value="">Auto-pick next available seat</option>'];
  for (const seat of available) {
    const label = `${seat.section} · Row ${seat.rowLabel} Seat ${seat.seatNumber} (${formatCurrency(seat.priceCents)})`;
    options.push(
      `<option value="${escapeHtml(seat.id)}">${escapeHtml(label)}</option>`
    );
  }

  select.innerHTML = options.join('');
  if (prevValue && available.some((s) => s.id === prevValue)) {
    select.value = prevValue;
  }
}

async function loadRushSeatsForSelectedEvent() {
  const select = $('rush-event-select');
  const eventId = (select && select.value) || state.selectedEventId;
  if (!eventId) {
    populateRushSeatSelect([]);
    return;
  }

  if (eventId === state.selectedEventId && state.seatmapSeats.length > 0) {
    state.rushSeats = state.seatmapSeats;
    populateRushSeatSelect(state.seatmapSeats);
    return;
  }

  try {
    const data = await apiRequest(
      `/api/events/${encodeURIComponent(eventId)}/seatmap`
    );
    state.rushSeats = Array.isArray(data && data.seats) ? data.seats : [];
    populateRushSeatSelect(state.rushSeats);
  } catch {
    populateRushSeatSelect([]);
  }
}

async function handleRunRush() {
  if (state.rushInFlight) return;
  const eventSelect = $('rush-event-select');
  const contendersInput = $('rush-contenders-input');
  const seatSelect = $('rush-seat-select');
  const resultsPanel = $('rush-results-panel');
  const runBtn = $('btn-run-rush');

  const eventId = eventSelect && eventSelect.value;
  if (!eventId) {
    showToast('Select an event before running a rush simulation.', 'error');
    return;
  }

  const rawContenders = Number(contendersInput ? contendersInput.value : 50);
  const contenders = Math.min(100, Math.max(10, Number.isFinite(rawContenders) ? Math.round(rawContenders) : 50));
  if (contendersInput) contendersInput.value = String(contenders);

  const seatId = seatSelect && seatSelect.value ? seatSelect.value : undefined;

  state.rushInFlight = true;
  if (runBtn) runBtn.disabled = true;
  if (resultsPanel) {
    resultsPanel.innerHTML = `<div class="empty-state">Launching ${escapeHtml(contenders)} concurrent reservation requests...</div>`;
  }

  try {
    const payload = seatId ? { contenders, seatId } : { contenders };
    const result = await apiRequest(
      `/api/events/${encodeURIComponent(eventId)}/simulate-rush`,
      {
        method: 'POST',
        body: payload,
      }
    );

    renderRushResults(result);
    showToast(
      `Rush complete: ${result.createdCount} won, ${result.conflictCount} blocked in ${result.durationMs}ms.`,
      result.zeroOversellVerified ? 'success' : 'error'
    );

    await refreshExploreAndHolds();
    await loadRushSeatsForSelectedEvent();
  } catch (err) {
    if (resultsPanel) {
      resultsPanel.innerHTML = `<div class="verify-invalid">${escapeHtml((err && err.message) || 'Rush simulation failed.')}</div>`;
    }
    showToast((err && err.message) || 'Rush simulation failed.', 'error');
  } finally {
    state.rushInFlight = false;
    if (runBtn) runBtn.disabled = false;
  }
}

function renderRushResults(result) {
  const panel = $('rush-results-panel');
  if (!panel || !result) return;

  const passed = Boolean(result.zeroOversellVerified);
  const verdictClass = passed ? 'verify-valid' : 'verify-invalid';

  panel.innerHTML = `
    <div class="rush-metrics-grid">
      <div class="metric-card">
        <span class="metric-label">Contenders</span>
        <strong class="metric-value">${escapeHtml(result.contenders)}</strong>
      </div>
      <div class="metric-card">
        <span class="metric-label">201 Created</span>
        <strong class="metric-value">${escapeHtml(result.createdCount)}</strong>
      </div>
      <div class="metric-card">
        <span class="metric-label">409 Conflict</span>
        <strong class="metric-value">${escapeHtml(result.conflictCount)}</strong>
      </div>
      <div class="metric-card">
        <span class="metric-label">Duration</span>
        <strong class="metric-value">${escapeHtml(result.durationMs)} ms</strong>
      </div>
      <div class="metric-card ${verdictClass}">
        <span class="metric-label">Zero Oversell</span>
        <strong class="metric-value">${passed ? 'PASS' : 'FAIL'}</strong>
      </div>
      <div class="metric-card">
        <span class="metric-label">Target Seat</span>
        <strong class="metric-value">${escapeHtml(result.seatLabel || result.seatId || '-')}</strong>
      </div>
      <div class="metric-card metric-card-wide">
        <span class="metric-label">Winner Reservation ID</span>
        <code class="metric-code">${escapeHtml(result.winnerReservationId || 'None')}</code>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Organizer & Gate Console
// ---------------------------------------------------------------------------

async function handleCreateEvent(event) {
  event.preventDefault();

  const titleInput = $('event-title-input');
  const venueInput = $('event-venue-input');
  const dateInput = $('event-date-input');
  const presetSelect = $('event-preset-select');
  const submitBtn = $('btn-create-event');

  const title = titleInput ? titleInput.value.trim() : '';
  const venue = venueInput ? venueInput.value.trim() : '';
  const dateVal = dateInput ? dateInput.value : '';
  const presetKey = presetSelect ? presetSelect.value : 'club';

  if (title.length < 3) {
    showToast('Event title must be at least 3 characters.', 'error');
    return;
  }
  if (venue.length < 2) {
    showToast('Venue name must be at least 2 characters.', 'error');
    return;
  }
  const parsedDate = new Date(dateVal);
  if (!dateVal || Number.isNaN(parsedDate.getTime())) {
    showToast('Please choose a valid event date and time.', 'error');
    return;
  }

  const sections = VENUE_PRESETS[presetKey] || VENUE_PRESETS.club;
  if (submitBtn) submitBtn.disabled = true;

  try {
    const res = await apiRequest('/api/events', {
      method: 'POST',
      body: {
        title,
        venue,
        eventDate: parsedDate.toISOString(),
        sections,
      },
    });

    const created = res && res.event;
    showToast(`Event "${(created && created.title) || title}" created!`, 'success');

    if (titleInput) titleInput.value = '';
    if (venueInput) venueInput.value = '';
    if (dateInput) dateInput.value = buildFutureDateTimeLocal(14);

    if (created && created.id) {
      state.selectedEventId = created.id;
      state.selectedSection = null;
    }

    await loadEvents({ preserveSelection: true });
    switchView('explore');
  } catch (err) {
    showToast((err && err.message) || 'Failed to create event.', 'error');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function verifyTicket(rawPayload) {
  const input = $('verify-payload-input');
  const resultBox = $('verify-result-box');
  const payload = (rawPayload !== undefined ? rawPayload : input ? input.value : '').trim();

  if (!payload) {
    if (resultBox) {
      resultBox.innerHTML =
        '<div class="verify-invalid">Enter a ticket QR payload to verify.</div>';
    }
    return;
  }

  if (input && input.value !== payload) {
    input.value = payload;
  }

  if (resultBox) {
    resultBox.innerHTML = '<div class="empty-state">Verifying ticket at gate...</div>';
  }

  try {
    const res = await apiRequest(
      `/api/tickets/verify?payload=${encodeURIComponent(payload)}`
    );

    if (!resultBox) return;

    if (res && res.valid && res.ticket) {
      const t = res.ticket;
      resultBox.innerHTML = `
        <div class="verify-valid">
          <div class="verify-status-header">VALID TICKET · ADMIT ONE</div>
          <p><strong>${escapeHtml(t.eventTitle)}</strong></p>
          <p>${escapeHtml(t.venue)} · ${escapeHtml(formatDateTime(t.eventDate))}</p>
          <p>
            Section <strong>${escapeHtml(t.section)}</strong> ·
            Row <strong>${escapeHtml(t.rowLabel)}</strong> ·
            Seat <strong>${escapeHtml(t.seatNumber)}</strong> ·
            ${escapeHtml(formatCurrency(t.priceCents))}
          </p>
          <p class="verify-meta">
            Reservation: <code>${escapeHtml(t.reservationId)}</code> ·
            Status: <strong>${escapeHtml(t.confirmedStatus)}</strong>
          </p>
        </div>
      `;
    } else {
      resultBox.innerHTML = `
        <div class="verify-invalid">
          <div class="verify-status-header">INVALID TICKET · DO NOT ADMIT</div>
          <p>${escapeHtml((res && res.reason) || 'Ticket could not be verified.')}</p>
        </div>
      `;
    }
  } catch (err) {
    if (resultBox) {
      resultBox.innerHTML = `
        <div class="verify-invalid">
          <div class="verify-status-header">VERIFICATION ERROR</div>
          <p>${escapeHtml((err && err.message) || 'Failed to verify ticket.')}</p>
        </div>
      `;
    }
  }
}

async function handleSweepExpired() {
  const btn = $('btn-sweep-expired');
  const textEl = $('sweep-result-text');

  if (btn) btn.disabled = true;
  if (textEl) textEl.textContent = 'Sweeping expired holds...';

  try {
    const res = await apiRequest('/api/maintenance/sweep', {
      method: 'POST',
    });
    const count = Number((res && res.expiredCount) || 0);
    const message = `Swept ${count} expired reservation${count === 1 ? '' : 's'}.`;
    if (textEl) textEl.textContent = message;
    showToast(message, 'info');
    await refreshExploreAndHolds();
  } catch (err) {
    const msg = (err && err.message) || 'Sweep failed.';
    if (textEl) textEl.textContent = msg;
    showToast(msg, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Event Listeners & Initialization
// ---------------------------------------------------------------------------

function bindEventListeners() {
  // Navigation tabs
  for (const tabId of ['tab-explore', 'tab-tickets', 'tab-rush', 'tab-organizer']) {
    const tab = $(tabId);
    if (!tab) continue;
    tab.addEventListener('click', () => {
      const targetView = tab.dataset.view;
      if (targetView) switchView(targetView);
    });
  }

  // New buyer session
  const newSessionBtn = $('btn-new-session');
  if (newSessionBtn) {
    newSessionBtn.addEventListener('click', async () => {
      state.userId = generateUuid();
      persistUserId(state.userId);
      updateSessionBadge();
      showToast(`Switched to new buyer session (${state.userId.slice(0, 8)}).`, 'info');
      await refreshExploreAndHolds();
    });
  }

  // Refresh events
  const refreshEventsBtn = $('btn-refresh-events');
  if (refreshEventsBtn) {
    refreshEventsBtn.addEventListener('click', async () => {
      refreshEventsBtn.disabled = true;
      try {
        await loadUserReservations();
        await loadEvents({ preserveSelection: true });
        showToast('Events & seatmap refreshed.', 'info');
      } catch (err) {
        showToast((err && err.message) || 'Failed to refresh events.', 'error');
      } finally {
        refreshEventsBtn.disabled = false;
      }
    });
  }

  // Event selection delegation
  const eventsGrid = $('events-grid');
  if (eventsGrid) {
    eventsGrid.addEventListener('click', (e) => {
      const card = e.target.closest('.event-card[data-event-id]');
      if (!card) return;
      const eventId = card.dataset.eventId;
      if (eventId && eventId !== state.selectedEventId) {
        void selectEvent(eventId);
      }
    });
  }

  // Section tabs delegation
  const sectionTabs = $('section-tabs');
  if (sectionTabs) {
    sectionTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.section-tab[data-section]');
      if (!btn || !state.selectedEventId) return;
      const sec = btn.dataset.section;
      if (!sec || sec === state.selectedSection) return;
      state.selectedSection = sec;
      const sections =
        (state.selectedEventDetail && state.selectedEventDetail.sections) || [];
      renderSectionTabs(sections);
      void loadSeatmap(state.selectedEventId, sec);
    });
  }

  // Quick-hold best available
  const bestAvailableBtn = $('btn-best-available');
  if (bestAvailableBtn) {
    bestAvailableBtn.addEventListener('click', () => {
      void handleBestAvailable();
    });
  }

  // Seat status filter
  const filterSelect = $('seat-filter-status');
  if (filterSelect) {
    filterSelect.addEventListener('change', () => {
      state.seatFilter = filterSelect.value === 'available' ? 'available' : 'all';
      renderSeatmap();
    });
  }

  // Seatmap click delegation
  const seatmapContainer = $('seatmap-container');
  if (seatmapContainer) {
    seatmapContainer.addEventListener('click', (e) => {
      const seatBtn = e.target.closest('.seat-btn[data-seat-id]');
      if (!seatBtn || seatBtn.disabled) return;
      const seatId = seatBtn.dataset.seatId;
      const status = seatBtn.dataset.seatStatus;

      if (status === 'AVAILABLE') {
        void reserveSeat(seatId);
      } else if (status === 'MINE') {
        const panel = $('hold-cart-panel');
        if (panel && typeof panel.scrollIntoView === 'function') {
          panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        showToast('You are currently holding this seat. Confirm or release it in your Hold Cart.', 'info');
      }
    });
  }

  // Hold cart item actions delegation
  const activeHoldsList = $('active-holds-list');
  if (activeHoldsList) {
    activeHoldsList.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-action][data-reservation-id]');
      if (!btn) return;
      const action = btn.dataset.action;
      const reservationId = btn.dataset.reservationId;
      btn.disabled = true;

      try {
        if (action === 'confirm-hold') {
          await confirmReservation(reservationId);
          await refreshExploreAndHolds();
        } else if (action === 'cancel-hold') {
          await cancelReservation(reservationId);
        }
      } finally {
        btn.disabled = false;
      }
    });
  }

  // Confirm all holds
  const confirmAllBtn = $('btn-confirm-all');
  if (confirmAllBtn) {
    confirmAllBtn.addEventListener('click', () => {
      void handleConfirmAll();
    });
  }

  // Tickets view refresh
  const refreshTicketsBtn = $('btn-refresh-tickets');
  if (refreshTicketsBtn) {
    refreshTicketsBtn.addEventListener('click', async () => {
      refreshTicketsBtn.disabled = true;
      try {
        await loadUserReservations();
        showToast('Tickets refreshed.', 'info');
      } finally {
        refreshTicketsBtn.disabled = false;
      }
    });
  }

  // Confirmed tickets actions delegation
  const ticketsGrid = $('confirmed-tickets-grid');
  if (ticketsGrid) {
    ticketsGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const payload = btn.dataset.payload || '';

      if (action === 'copy-payload') {
        void copyTextToClipboard(payload);
      } else if (action === 'verify-at-gate') {
        switchView('organizer');
        void verifyTicket(payload);
      }
    });
  }

  // Rush lab controls
  const rushEventSelect = $('rush-event-select');
  if (rushEventSelect) {
    rushEventSelect.addEventListener('change', () => {
      state.rushEventId = rushEventSelect.value || null;
      void loadRushSeatsForSelectedEvent();
    });
  }

  const runRushBtn = $('btn-run-rush');
  if (runRushBtn) {
    runRushBtn.addEventListener('click', () => {
      void handleRunRush();
    });
  }

  // Organizer create event form
  const createEventForm = $('create-event-form');
  if (createEventForm) {
    createEventForm.addEventListener('submit', (e) => {
      void handleCreateEvent(e);
    });
  }

  // Gate scanner
  const verifyBtn = $('btn-verify-ticket');
  if (verifyBtn) {
    verifyBtn.addEventListener('click', () => {
      void verifyTicket();
    });
  }

  const verifyInput = $('verify-payload-input');
  if (verifyInput) {
    verifyInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void verifyTicket();
      }
    });
  }

  // Maintenance sweep
  const sweepBtn = $('btn-sweep-expired');
  if (sweepBtn) {
    sweepBtn.addEventListener('click', () => {
      void handleSweepExpired();
    });
  }
}

async function init() {
  state.userId = loadOrCreateUserId();
  updateSessionBadge();

  const dateInput = $('event-date-input');
  if (dateInput && !dateInput.value) {
    dateInput.value = buildFutureDateTimeLocal(14);
  }

  bindEventListeners();

  // Start live 1s countdown interval & 30s health polling
  state.timerIntervalId = window.setInterval(tickHoldTimers, 1000);
  state.healthIntervalId = window.setInterval(() => {
    void checkHealth();
  }, 30000);

  await checkHealth();
  await loadUserReservations();
  try {
    await loadEvents({ preserveSelection: false });
  } catch (err) {
    showToast((err && err.message) || 'Failed to load events.', 'error');
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void init();
  });
} else {
  void init();
}
