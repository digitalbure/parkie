# Domain core (Phase 0)

Pure TypeScript business logic. **No Firebase imports here** (enforced by an ESLint `no-restricted-imports`
rule) – everything is unit-testable in isolation. Times are UTC epoch milliseconds, money is integer cents
(FJD), plates are normalised. Import from `./domain` (the barrel) or a module directly.

| Module             | Spec section     | What it gives you                                                                                                                        |
| ------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `plate.ts`         | 3A / 7.2         | `normalisePlate()`, lenient `validatePlate()`, `toPlate()` (identity + display)                                                          |
| `money.ts`         | –                | `Cents`, half-up integer rounding, `percentOf` / `addPercent`, `formatFJD`                                                               |
| `time.ts`          | –                | `fijiLocal()` (Fiji date, month, weekday, minute of day via `Intl`)                                                                      |
| `versioning.ts`    | 13.1             | `resolveVersion()`: the rate table / policy version in force at an instant                                                               |
| `pricing/`         | 8 (rate builder) | `priceSession()`, `validateRateTable()`                                                                                                  |
| `policy/`          | 10.3             | `createPolicy()` with the §10.3 defaults, `validatePolicy()`, `noticeDeadlines()`, `escalatedAmount()`, delayed-booking limit, reminders |
| `session-state.ts` | 10.1             | `transitionSession()`                                                                                                                    |
| `notice-state.ts`  | 10.2 / 10.4      | `transitionNotice()`, `isDuplicateNotice()`, `shouldVoidForPriorPayment()`                                                               |
| `entitlements/`    | 2.2              | §2.2 plan/module matrix, `computeEntitlements()`, `hasModule()`, soft limits, plan changes                                               |
| `gate-decision.ts` | 8.1 / 23.1       | `decideGate()`                                                                                                                           |
| `state-machine.ts` | –                | Shared `Transition` result type                                                                                                          |

## Conventions

- **Transitions never throw for business reasons.** `transitionSession` / `transitionNotice` return
  `{ ok: true, state, effects }` or `{ ok: false, error }`. They never mutate their input. `effects` are
  instructions for the server (issue a notice, collect a fee …); the domain performs none of them.
- **Time-driven moves use a `TICK`** carrying the server clock; the function works out what is due. The
  notice machine also applies any escalation/referral already due before judging another event, so a late
  tick can never let a payment be taken at an out-of-date amount.
- **"Passes" means strictly after:** a session expires when `now > endAt`, a notice escalates when
  `now > escalatesAt`. Windows ("within 10 min", "14 days to dispute") include their last instant.
- **Versions:** quotes carry `rateTableId`/`rateTableVersion`; notices store `policyVersion` and refuse events
  judged under a different version.
- **Tests are table-driven** next to the code. State machines have a full status × event legality matrix;
  `decideGate` is also checked over every combination of its inputs.

## Decisions confirmed with the product owner

These were not in the design doc and were settled before building:

1. **Plate validation is lenient**: 2–8 letters/digits after normalising. No Fiji-specific format is
   claimed because the doc does not list any.
2. **Part-hour pricing supports both modes** per rate table: `perUnit` (every _started_ block of
   `unitMinutes` is charged in full; 60 = per hour, 15 = part-hour blocks) and `proRata` (per minute, rounded
   half-up once per day). A free first X minutes is available in both.
3. **Daily cap is per Fiji calendar day**; **min stay = minimum billed duration**; **max stay = request rejected**.
4. **Notice edges**: a notice can be paid from `ISSUED` and `ESCALATED` (at the escalated amount);
   `WAIVED` and `VOID` apply only to open notices (`ISSUED`, `DISPUTED`, `ESCALATED`, `REFERRED`);
   `PAID`, `CANCELLED`, `CANCELLED_PARKING_PAID`, `VOID` and `WAIVED` are final.
5. **Gate exits**: an unpaid exit returns `HOLD_FOR_PAYMENT` (with an attendant override) and never depends on
   operator subscription state. The block list applies at **entry only**. Missing data or being offline at exit
   **fails open**.
6. **"Dispute clock stops while open"** pauses the payment, escalation and referral deadlines: time spent in
   `DISPUTED` is added to them on rejection. The 14-day dispute window and the pay-after-booking window are
   not paused.
7. **First-offence warning** (`policy.firstOffenceWarning`): a plate's earlier outcomes at the same operator
   (all zones, no time window) are passed in `ctx.offenceHistory`. Voided, waived and cancelled notices do not
   count; issued, paid, escalated, referred and disputed notices and earlier warnings do. A first offence returns
   a rejection with reason `FIRST_OFFENCE_WARNING` (no notice); the caller records a `WARNING` outcome so the
   next offence issues a notice. If the setting is on and no history is supplied the submission is rejected
   (`OFFENCE_HISTORY_REQUIRED`), never issued by default.

## Interpretations to confirm

Smaller gaps where the doc is silent and the narrowest reading was taken. Each is isolated and covered by
tests, so changing one is a small edit. See the PR description for the same list.

- **Pricing:** a stay inside the free period costs nothing whatever the min stay; otherwise the stay is
  raised to the min stay, then the free period is subtracted. A `perUnit` block is priced by the band in force
  when the block starts. Gated settle-in buffer: effective free time is `max(freeMinutes, settleInMinutes)`.
  Rate tables must cover every minute of every weekday exactly once (gaps and overlaps are invalid); bands do
  not cross midnight; public holidays are not modelled. Vehicle classes are the union of §8 and §8.2.
- **Session:** "driver ends early" is allowed from `ACTIVE` only (the table says `ACTIVE`, whereas "extended"
  lists `ACTIVE / EXPIRING`). One delayed booking per overstay (it may run again only after a paid one). The
  per-plate monthly limit counts a Fiji calendar month. `CAR_GONE` applies only once an unpaid booking is
  waiting on the officer. Paying in `GRACE` needs a new end later than the original end.
- **Notice:** a payment confirmed at the _same instant_ as the notice does not void it (the doc says
  "precedes"). A duplicate is blocked whatever the earlier notice's status. A waiver above the operator's
  threshold needs two distinct approvers; the doc gives no threshold, so none is required unless set.
  `carGoneAction` has **no default**: the operator must choose.
- **Entitlements:** `parkingCredit` is included on every plan (its launch timing is a rollout flag, not an
  entitlement); the bays limit is treated like sites/officers; trial expiry and cancellation are the billing
  service's concern and are not modelled.
- **Gate:** the unpaid-notices check sits after the exemption and before the pass, at entry only. Not covered:
  after-hours behaviour (precedence vs passes is undefined), plate-not-read/misread flows and tailgating.
