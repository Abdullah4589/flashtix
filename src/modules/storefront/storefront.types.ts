import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { TicketFulfillmentQueue } from '../../workers/ticketWorker.js';
import type {
  EventSummaryDto,
  ReservationStatus,
  SeatStatus,
} from '../reservations/reservations.types.js';

export interface StorefrontRoutesOptions {
  dbPool: pg.Pool;
  redisClient: Redis;
  getTicketQueue: () => TicketFulfillmentQueue;
}

export interface SectionSummaryDto {
  section: string;
  priceCents: number;
  totalSeats: number;
  availableSeats: number;
  reservedSeats: number;
  bookedSeats: number;
  rowCount: number;
  seatsPerRow: number;
}

export interface EventDetailResponse {
  event: EventSummaryDto;
  sections: SectionSummaryDto[];
}

export interface SeatmapSeatDto {
  id: string;
  eventId: string;
  section: string;
  rowLabel: string;
  seatNumber: number;
  priceCents: number;
  status: SeatStatus;
  version: number;
}

export interface EventSeatmapResponse {
  eventId: string;
  section: string;
  count: number;
  seats: SeatmapSeatDto[];
}

export interface CreateEventSectionInput {
  section: string;
  rows: number;
  seatsPerRow: number;
  priceCents: number;
}

export interface CreateEventBody {
  title: string;
  venue: string;
  eventDate: string;
  sections?: CreateEventSectionInput[];
}

export interface UserReservationEventDto {
  id: string;
  title: string;
  venue: string;
  eventDate: string;
}

export interface UserReservationSeatDto {
  section: string;
  rowLabel: string;
  seatNumber: number;
  priceCents: number;
  status: SeatStatus;
}

export interface UserReservationItemDto {
  id: string;
  userId: string;
  seatId: string;
  status: ReservationStatus;
  expiresAt: string;
  createdAt: string;
  stripeSessionId: string | null;
  qrPayload: string | null;
  event: UserReservationEventDto;
  seat: UserReservationSeatDto;
}

export interface UserReservationsResponse {
  userId: string;
  count: number;
  reservations: UserReservationItemDto[];
}

export interface ReservationActionBody {
  userId: string;
}

export interface VerifiedTicketDto {
  reservationId: string;
  userId: string;
  eventTitle: string;
  venue: string;
  eventDate: string;
  section: string;
  rowLabel: string;
  seatNumber: number;
  priceCents: number;
  confirmedStatus: ReservationStatus;
}

export interface VerifyTicketResponse {
  valid: boolean;
  reason?: string;
  ticket?: VerifiedTicketDto;
}

export interface SimulateRushBody {
  seatId?: string;
  contenders?: number;
}

export interface SimulateRushResponse {
  seatId: string;
  seatLabel: string;
  contenders: number;
  createdCount: number;
  conflictCount: number;
  durationMs: number;
  winnerReservationId: string | null;
  zeroOversellVerified: boolean;
}
