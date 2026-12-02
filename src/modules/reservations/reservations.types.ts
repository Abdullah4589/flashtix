export type ReservationStatus = 'PENDING' | 'CONFIRMED' | 'EXPIRED' | 'FAILED';

export type SeatStatus = 'AVAILABLE' | 'RESERVED' | 'BOOKED';

export interface ReservationDto {
  id: string;
  userId: string;
  seatId: string;
  idempotencyKey: string;
  stripeSessionId: string | null;
  status: ReservationStatus;
  expiresAt: string;
  createdAt: string;
}

export interface AvailableSeatDto {
  id: string;
  eventId: string;
  section: string;
  rowLabel: string;
  seatNumber: number;
  priceCents: number;
  status: SeatStatus;
  version: number;
}

export interface EventSummaryDto {
  id: string;
  title: string;
  venue: string;
  eventDate: string;
  totalSeats: number;
  availableSeats: number;
  reservedSeats: number;
  bookedSeats: number;
}

export interface CreateReservationBody {
  seatId: string;
  userId: string;
}

export interface EventSeatsParams {
  eventId: string;
}
