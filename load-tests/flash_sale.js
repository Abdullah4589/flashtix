import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate } from 'k6/metrics';

http.setResponseCallback(http.expectedStatuses(200, 201, 409));

const created201 = new Counter('reservations_201_created');
const conflict409 = new Counter('reservations_409_conflict');
const unexpectedStatus = new Counter('reservations_unexpected_status');
const validOutcomeRate = new Rate('valid_outcome_rate');

export const options = {
  vus: 500,
  duration: '15s',
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: {
    http_req_duration: ['p(95)<500', 'p(99)<1000'],
    reservations_201_created: ['count==50'],
    reservations_409_conflict: ['count>0'],
    reservations_unexpected_status: ['count==0'],
    valid_outcome_rate: ['rate==1'],
  },
};

function uniqueUuid(vu, iter) {
  const vuHex = vu.toString(16).padStart(8, '0');
  const iterHex = iter.toString(16).padStart(12, '0');
  const randHex = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  return `${vuHex}-${randHex.slice(0, 4)}-4${randHex.slice(5, 8)}-8000-${iterHex}`;
}

export function setup() {
  const baseUrl = __ENV.BASE_URL || 'http://127.0.0.1:3000';
  let eventId = __ENV.EVENT_ID;

  if (!eventId) {
    const eventsRes = http.get(`${baseUrl}/api/events`);
    if (eventsRes.status !== 200) {
      throw new Error(`Failed to fetch events (${eventsRes.status}): ${eventsRes.body}`);
    }
    const eventsBody = eventsRes.json();
    if (!eventsBody.events || eventsBody.events.length === 0) {
      throw new Error('No events found in database. Seed the database before running k6.');
    }
    eventId = eventsBody.events[0].id;
  }

  const seatsRes = http.get(`${baseUrl}/api/events/${eventId}/seats`);
  if (seatsRes.status !== 200) {
    throw new Error(`Failed to fetch seats (${seatsRes.status}): ${seatsRes.body}`);
  }

  const seatsBody = seatsRes.json();
  const availableSeats = (seatsBody.seats || [])
    .filter((seat) => seat.status === 'AVAILABLE')
    .slice(0, 50)
    .map((seat) => seat.id);

  if (availableSeats.length < 50) {
    throw new Error(
      `Expected at least 50 AVAILABLE seats for event ${eventId}, found ${availableSeats.length}`,
    );
  }

  return {
    baseUrl,
    eventId,
    seatIds: availableSeats,
  };
}

export default function (data) {
  if (__ITER === 0) {
    sleep(((__VU - 1) / 500) * 2.0);
  }

  const seatId = data.seatIds[Math.floor(Math.random() * data.seatIds.length)];
  const userId = uniqueUuid(__VU, __ITER);
  const idempotencyKey = `k6-vu${__VU}-it${__ITER}-${userId.slice(9, 13)}`;

  const res = http.post(
    `${data.baseUrl}/api/reservations`,
    JSON.stringify({ seatId, userId }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      tags: { endpoint: 'post_reservations' },
    },
  );

  if (res.status === 201) {
    created201.add(1);
    validOutcomeRate.add(true);
  } else if (res.status === 409) {
    conflict409.add(1);
    validOutcomeRate.add(true);
  } else {
    unexpectedStatus.add(1);
    validOutcomeRate.add(false);
  }

  check(res, {
    'status is 201 Created or 409 Conflict': (r) => r.status === 201 || r.status === 409,
  });

  sleep(1);
}
