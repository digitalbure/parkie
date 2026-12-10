/**
 * Shared result type for the pure transition functions (session §10.1, notice §10.2).
 *
 * Transition functions never throw for business reasons and never mutate their input: an event that
 * is not allowed returns `{ ok: false }` and the caller keeps the old state. `effects` are
 * instructions for the server (issue a notice, schedule a refund …); the domain performs none.
 */

export type TransitionErrorCode =
  /** The event is not in the transition table for the current status. */
  | "ILLEGAL_TRANSITION"
  /** The event's own data is invalid (e.g. a new end time that is not later). */
  | "INVALID_EVENT"
  /** The transition exists but a rule from the policy forbids it right now. */
  | "NOT_ALLOWED"
  /** The time window for the transition has closed. */
  | "WINDOW_CLOSED";

export interface TransitionError {
  code: TransitionErrorCode;
  /** Stable machine-readable reason, e.g. `DELAYED_BOOKING_LIMIT`. */
  reason: string;
  message: string;
}

export type Transition<S, F> =
  { ok: true; state: S; effects: F[] } | { ok: false; error: TransitionError };

export function accept<S, F>(state: S, effects: F[] = []): Transition<S, F> {
  return { ok: true, state, effects };
}

export function reject<S, F>(
  code: TransitionErrorCode,
  reason: string,
  message: string,
): Transition<S, F> {
  return { ok: false, error: { code, reason, message } };
}
