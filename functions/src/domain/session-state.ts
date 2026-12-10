import { checkDelayedBookingAllowed, type EnforcementPolicy } from "./policy";
import { accept, reject, type Transition } from "./state-machine";
import { MINUTE_MS } from "./time";

/**
 * Session state machine (§10.1), run server-side only.
 *
 *   —                 payment confirmed        → ACTIVE
 *   ACTIVE            time left ≤ threshold    → EXPIRING
 *   ACTIVE/EXPIRING   extended                 → ACTIVE (same session, new end)
 *   ACTIVE/EXPIRING   end time passes          → EXPIRED
 *   ACTIVE            driver ends early        → ENDED (refund if the operator allows it)
 *   EXPIRED           officer starts delayed   → GRACE
 *   GRACE             driver pays in window    → ACTIVE (charged from the original end time)
 *   GRACE             window ends unpaid       → EXPIRED (notice auto-issued, or revisit list)
 *
 * Anything not listed is an illegal transition. Time-driven moves are fired by a TICK event carrying
 * the server's clock; the function derives which of them is due.
 */

export type SessionStatus = "ACTIVE" | "EXPIRING" | "EXPIRED" | "ENDED" | "GRACE";

/** What became of the session's delayed booking (§10.1/§10.4). */
export type DelayedBookingStatus =
  | "NONE"
  /** In GRACE. */
  | "OPEN"
  /** The driver paid within the window; the session is ACTIVE again. */
  | "RESOLVED"
  /** Window ended unpaid and the operator wants the officer to confirm (revisit list). */
  | "AWAITING_OFFICER"
  /** Window ended unpaid and the notice was auto-issued, or the car-gone decision was applied. */
  | "CLOSED";

export interface SessionState {
  status: SessionStatus;
  /** UTC epoch ms. */
  startAt: number;
  /** Paid-until. While in GRACE this is still the ORIGINAL end time. */
  endAt: number;
  /** Set only in GRACE. */
  graceEndsAt?: number;
  delayedBooking: DelayedBookingStatus;
}

export type SessionEvent =
  | { type: "PAYMENT_CONFIRMED"; startAt: number; endAt: number }
  | { type: "TICK"; now: number }
  | { type: "EXTENDED"; newEndAt: number }
  | { type: "ENDED_EARLY"; refundAllowed: boolean }
  | { type: "DELAYED_BOOKING_STARTED"; now: number }
  | { type: "GRACE_PAID"; now: number; newEndAt: number }
  | { type: "CAR_GONE" };

export type SessionEffect =
  | { type: "START_DELAYED_BOOKING"; expiresAt: number }
  /** Charge the driver from this instant (the original end time) and close the delayed booking. */
  | { type: "RESOLVE_DELAYED_BOOKING"; chargeFromMs: number }
  | { type: "ISSUE_NOTICE" }
  | { type: "ADD_TO_REVISIT_LIST" }
  | { type: "REFUND" }
  | { type: "ISSUE_NOTICE_ON_EVIDENCE" }
  | { type: "CANCEL_DELAYED_BOOKING" };

export interface SessionContext {
  policy: EnforcementPolicy;
  /** Delayed bookings already started for this plate in the current Fiji calendar month. */
  delayedBookingsUsedThisMonth?: number;
}

export type SessionTransition = Transition<SessionState, SessionEffect>;

const illegal = (state: SessionState | undefined, event: SessionEvent): SessionTransition =>
  reject(
    "ILLEGAL_TRANSITION",
    "ILLEGAL_TRANSITION",
    `${event.type} is not allowed from ${state ? state.status : "no session"}`,
  );

export function transitionSession(
  state: SessionState | undefined,
  event: SessionEvent,
  ctx: SessionContext,
): SessionTransition {
  if (state === undefined) {
    if (event.type !== "PAYMENT_CONFIRMED") return illegal(state, event);
    if (!(event.endAt > event.startAt)) {
      return reject("INVALID_EVENT", "END_NOT_AFTER_START", "endAt must be after startAt");
    }
    return accept({
      status: "ACTIVE",
      startAt: event.startAt,
      endAt: event.endAt,
      delayedBooking: "NONE",
    });
  }

  switch (event.type) {
    case "PAYMENT_CONFIRMED":
      // A new payment on an existing session arrives as EXTENDED / GRACE_PAID.
      return illegal(state, event);

    case "TICK":
      return tick(state, event.now, ctx.policy);

    case "EXTENDED": {
      if (state.status !== "ACTIVE" && state.status !== "EXPIRING") return illegal(state, event);
      if (!(event.newEndAt > state.endAt)) {
        return reject(
          "INVALID_EVENT",
          "END_NOT_LATER",
          "newEndAt must be later than the current end",
        );
      }
      return accept({ ...state, status: "ACTIVE", endAt: event.newEndAt });
    }

    case "ENDED_EARLY": {
      if (state.status !== "ACTIVE") return illegal(state, event);
      return accept({ ...state, status: "ENDED" }, event.refundAllowed ? [{ type: "REFUND" }] : []);
    }

    case "DELAYED_BOOKING_STARTED": {
      if (state.status !== "EXPIRED") return illegal(state, event);
      if (state.delayedBooking !== "NONE" && state.delayedBooking !== "RESOLVED") {
        return reject(
          "NOT_ALLOWED",
          "DELAYED_BOOKING_ALREADY_RUN",
          "a delayed booking has already run for this overstay",
        );
      }
      const check = checkDelayedBookingAllowed(ctx.policy, ctx.delayedBookingsUsedThisMonth ?? 0);
      if (!check.ok) {
        return reject(
          "NOT_ALLOWED",
          check.reason === "DISABLED" ? "DELAYED_BOOKING_DISABLED" : "DELAYED_BOOKING_LIMIT",
          check.reason === "DISABLED"
            ? "delayed booking is not enabled for this operator"
            : "monthly delayed-booking limit reached for this plate: Book Now only",
        );
      }
      const expiresAt = event.now + ctx.policy.delayedBookingWindowMinutes * MINUTE_MS;
      return accept({ ...state, status: "GRACE", graceEndsAt: expiresAt, delayedBooking: "OPEN" }, [
        { type: "START_DELAYED_BOOKING", expiresAt },
      ]);
    }

    case "GRACE_PAID": {
      if (state.status !== "GRACE" || state.graceEndsAt === undefined) return illegal(state, event);
      if (event.now > state.graceEndsAt) {
        return reject(
          "WINDOW_CLOSED",
          "GRACE_WINDOW_CLOSED",
          "the delayed-booking window has ended",
        );
      }
      if (!(event.newEndAt > state.endAt)) {
        return reject(
          "INVALID_EVENT",
          "END_NOT_LATER",
          "newEndAt must be later than the original end",
        );
      }
      return accept(
        {
          ...withoutGrace(state),
          status: "ACTIVE",
          endAt: event.newEndAt,
          delayedBooking: "RESOLVED",
        },
        [{ type: "RESOLVE_DELAYED_BOOKING", chargeFromMs: state.endAt }],
      );
    }

    case "CAR_GONE": {
      // §10.4: the delayed booking stays open while in GRACE; the operator's setting applies only
      // once it has expired unpaid and the officer is dealing with it.
      if (state.status !== "EXPIRED" || state.delayedBooking !== "AWAITING_OFFICER") {
        return illegal(state, event);
      }
      return accept({ ...state, delayedBooking: "CLOSED" }, [
        ctx.policy.carGoneAction === "issueOnEvidence"
          ? { type: "ISSUE_NOTICE_ON_EVIDENCE" }
          : { type: "CANCEL_DELAYED_BOOKING" },
      ]);
    }
  }
}

function withoutGrace(state: SessionState): SessionState {
  const next = { ...state };
  delete next.graceEndsAt;
  return next;
}

function tick(state: SessionState, now: number, policy: EnforcementPolicy): SessionTransition {
  switch (state.status) {
    case "ACTIVE":
    case "EXPIRING": {
      if (now > state.endAt) return accept({ ...state, status: "EXPIRED" });
      const timeLeft = state.endAt - now;
      if (state.status === "ACTIVE" && timeLeft <= policy.expiringThresholdMinutes * MINUTE_MS) {
        return accept({ ...state, status: "EXPIRING" });
      }
      return accept(state);
    }
    case "GRACE": {
      if (state.graceEndsAt === undefined || now <= state.graceEndsAt) return accept(state);
      const rest = withoutGrace(state);
      if (policy.onDelayedBookingExpiry === "autoIssue") {
        return accept({ ...rest, status: "EXPIRED", delayedBooking: "CLOSED" }, [
          { type: "ISSUE_NOTICE" },
        ]);
      }
      return accept({ ...rest, status: "EXPIRED", delayedBooking: "AWAITING_OFFICER" }, [
        { type: "ADD_TO_REVISIT_LIST" },
      ]);
    }
    case "EXPIRED":
    case "ENDED":
      return accept(state);
  }
}
