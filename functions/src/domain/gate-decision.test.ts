import { describe, expect, it } from "vitest";
import {
  decideGate,
  type GateDecision,
  type GateInput,
  type GateReason,
  type GateSettings,
} from "./gate-decision";
import { MINUTE_MS } from "./time";

const NOW = Date.parse("2026-12-10T10:00:00Z");
const min = (n: number) => n * MINUTE_MS;

const settings = (over: Partial<GateSettings> = {}): GateSettings => ({
  blockedPlateAction: "deny",
  unpaidNoticeAction: "allowWithReminder",
  offlinePolicy: "knownOnly",
  exitGraceMinutes: 15,
  ...over,
});

const base: Omit<GateInput, "direction"> = {
  now: NOW,
  online: true,
  isBlocked: false,
  hasExemption: false,
  hasValidPass: false,
  hasCreditOrSavedPayment: false,
  hasUnpaidNotices: false,
  plateKnown: true,
};

const entry = (over: Partial<GateInput> = {}, s = settings()) =>
  decideGate({ ...base, direction: "entry", ...over }, s);

const exit = (over: Partial<GateInput> = {}, s = settings()) =>
  decideGate({ ...base, direction: "exit", exit: { amountDueCents: 300 }, ...over }, s);

const summary = (d: GateDecision) => [d.action, d.reason] as const;

describe("ENTRY: block list → exemption → pass → credit → pay at exit", () => {
  it.each<[string, Partial<GateInput>, GateSettings, string, GateReason]>([
    ["nothing special: the visit opens and is paid at exit", {}, settings(), "OPEN", "PAY_AT_EXIT"],
    [
      "saved card / credit: opens, charged hands-free",
      { hasCreditOrSavedPayment: true },
      settings(),
      "OPEN",
      "CREDIT_OR_SAVED_PAYMENT",
    ],
    [
      "valid pass",
      { hasValidPass: true, hasCreditOrSavedPayment: true },
      settings(),
      "OPEN",
      "VALID_PASS",
    ],
    [
      "exemption beats a pass",
      { hasExemption: true, hasValidPass: true },
      settings(),
      "OPEN",
      "EXEMPTION",
    ],
    [
      "blocked + deny: denied, even with an exemption and a pass",
      { isBlocked: true, hasExemption: true, hasValidPass: true },
      settings({ blockedPlateAction: "deny" }),
      "DENY",
      "BLOCKED_PLATE_DENIED",
    ],
    [
      "blocked + allow-with-alert: opens with an alert",
      { isBlocked: true },
      settings({ blockedPlateAction: "allowWithAlert" }),
      "OPEN",
      "BLOCKED_PLATE_ALLOWED_WITH_ALERT",
    ],
  ])("%s", (_n, over, s, action, reason) => {
    expect(summary(entry(over, s))).toEqual([action, reason]);
  });

  it("a blocked plate raises an alert whichever way the operator chose", () => {
    expect(entry({ isBlocked: true }, settings({ blockedPlateAction: "deny" })).alerts).toEqual([
      "BLOCKED_PLATE",
    ]);
    expect(
      entry({ isBlocked: true }, settings({ blockedPlateAction: "allowWithAlert" })).alerts,
    ).toEqual(["BLOCKED_PLATE"]);
  });

  it("a denied entry can be overridden by an attendant", () => {
    expect(entry({ isBlocked: true }).attendantCanOverride).toBe(true);
  });

  describe("plates with unpaid notices (entry only)", () => {
    it("allow-with-reminder: opens and carries the reminder", () => {
      const d = entry(
        { hasUnpaidNotices: true },
        settings({ unpaidNoticeAction: "allowWithReminder" }),
      );
      expect(summary(d)).toEqual(["OPEN", "PAY_AT_EXIT"]);
      expect(d.reminder).toBe("UNPAID_NOTICES");
    });
    it("deny: denied", () => {
      expect(
        summary(entry({ hasUnpaidNotices: true }, settings({ unpaidNoticeAction: "deny" }))),
      ).toEqual(["DENY", "UNPAID_NOTICES_DENIED"]);
    });
    it("an exemption is let in regardless of unpaid notices", () => {
      expect(
        summary(
          entry(
            { hasUnpaidNotices: true, hasExemption: true },
            settings({ unpaidNoticeAction: "deny" }),
          ),
        ),
      ).toEqual(["OPEN", "EXEMPTION"]);
    });
    it("no reminder when there are no unpaid notices", () => {
      expect(entry().reminder).toBeUndefined();
    });
  });

  describe("offline policy (§23.1)", () => {
    const offline = { online: false };
    it.each<[string, Partial<GateInput>, GateSettings, string, GateReason]>([
      [
        "knownOnly + known plate: opens, charged on reconnect",
        { plateKnown: true },
        settings({ offlinePolicy: "knownOnly" }),
        "OPEN",
        "OFFLINE_OPEN",
      ],
      [
        "knownOnly + unknown plate: stays closed",
        { plateKnown: false },
        settings({ offlinePolicy: "knownOnly" }),
        "DENY",
        "OFFLINE_UNKNOWN_PLATE",
      ],
      [
        "knownOnly + unknown plate but a valid pass (a permit)",
        { plateKnown: false, hasValidPass: true },
        settings({ offlinePolicy: "knownOnly" }),
        "OPEN",
        "VALID_PASS",
      ],
      [
        "knownOnly + unknown plate but exempt",
        { plateKnown: false, hasExemption: true },
        settings({ offlinePolicy: "knownOnly" }),
        "OPEN",
        "EXEMPTION",
      ],
      [
        "openAll + unknown plate: opens, charged on reconnect",
        { plateKnown: false },
        settings({ offlinePolicy: "openAll" }),
        "OPEN",
        "OFFLINE_OPEN",
      ],
    ])("%s", (_n, over, s, action, reason) => {
      expect(summary(entry({ ...offline, ...over }, s))).toEqual([action, reason]);
    });

    it("offline entries are charged on reconnect", () => {
      expect(entry({ ...offline }).charge).toBe("ON_RECONNECT");
    });

    it("a blocked plate is still denied offline", () => {
      expect(summary(entry({ ...offline, isBlocked: true }))).toEqual([
        "DENY",
        "BLOCKED_PLATE_DENIED",
      ]);
    });
  });

  it("DENY at entry only ever comes from the block list, unpaid notices or the offline policy", () => {
    const allowed: GateReason[] = [
      "BLOCKED_PLATE_DENIED",
      "UNPAID_NOTICES_DENIED",
      "OFFLINE_UNKNOWN_PLATE",
    ];
    for (const d of allCombinations("entry")) {
      if (d.action === "DENY") expect(allowed).toContain(d.reason);
    }
  });
});

describe("EXIT: block list does not apply; pay at exit is the only hold", () => {
  it.each<[string, Partial<GateInput>, string, GateReason]>([
    ["owes money, nothing else: held for payment", {}, "HOLD_FOR_PAYMENT", "PAYMENT_REQUIRED"],
    ["valid pass", { hasValidPass: true }, "OPEN", "VALID_PASS"],
    ["exemption", { hasExemption: true }, "OPEN", "EXEMPTION"],
    ["credit / saved card", { hasCreditOrSavedPayment: true }, "OPEN", "CREDIT_OR_SAVED_PAYMENT"],
    [
      "exemption beats credit",
      { hasExemption: true, hasCreditOrSavedPayment: true },
      "OPEN",
      "EXEMPTION",
    ],
    [
      "pass beats credit",
      { hasValidPass: true, hasCreditOrSavedPayment: true },
      "OPEN",
      "VALID_PASS",
    ],
  ])("%s", (_n, over, action, reason) => {
    expect(summary(exit(over))).toEqual([action, reason]);
  });

  describe("blocked plate already inside: never trapped (block list is entry-only)", () => {
    it.each<[string, Partial<GateInput>]>([
      ["owing money", {}],
      ["with credit", { hasCreditOrSavedPayment: true }],
      ["offline", { online: false }],
      ["with unknown amount", { exit: {} }],
    ])("%s -> opens with an alert", (_n, over) => {
      const d = exit({ isBlocked: true, ...over }, settings({ blockedPlateAction: "deny" }));
      expect(summary(d)).toEqual(["OPEN", "BLOCKED_PLATE_EXIT_ALLOWED"]);
      expect(d.alerts).toEqual(["BLOCKED_PLATE"]);
    });

    it("keeps the amount owed on the decision so the debt can be pursued", () => {
      expect(exit({ isBlocked: true }).amountDueCents).toBe(300);
    });
  });

  describe("the hold", () => {
    it("states the amount owed and always allows an attendant override", () => {
      expect(exit()).toEqual({
        action: "HOLD_FOR_PAYMENT",
        reason: "PAYMENT_REQUIRED",
        alerts: [],
        amountDueCents: 300,
        attendantCanOverride: true,
      });
    });

    it.each([0, 1])("amount owed %d: only a positive balance holds", (amount) => {
      const d = exit({ exit: { amountDueCents: amount } });
      expect(d.action).toBe(amount === 0 ? "OPEN" : "HOLD_FOR_PAYMENT");
    });

    it("zero owed (free period, or already settled) opens", () => {
      expect(summary(exit({ exit: { amountDueCents: 0 } }))).toEqual(["OPEN", "NOTHING_DUE"]);
    });
  });

  describe("paid, then time to reach the exit (15 min grace)", () => {
    const paidUntil = NOW;
    it.each([
      ["when the paid time ends", NOW, true],
      ["14 min after", NOW + min(14), true],
      ["exactly at the end of the grace", NOW + min(15), true],
      ["1 ms after the grace", NOW + min(15) + 1, false],
    ])("leaving %s -> open=%s", (_n, now, isOpen) => {
      const d = exit({ now, exit: { paidUntil, amountDueCents: 150 } });
      expect(d.action).toBe(isOpen ? "OPEN" : "HOLD_FOR_PAYMENT");
      if (isOpen) expect(d.reason).toBe("PAID_WITHIN_EXIT_GRACE");
      // Extra time past the grace shows up as the (caller-priced) amount still owed.
      else expect(d.amountDueCents).toBe(150);
    });

    it("uses the operator's grace", () => {
      const s = settings({ exitGraceMinutes: 5 });
      expect(exit({ now: NOW + min(5), exit: { paidUntil, amountDueCents: 50 } }, s).action).toBe(
        "OPEN",
      );
      expect(exit({ now: NOW + min(6), exit: { paidUntil, amountDueCents: 50 } }, s).action).toBe(
        "HOLD_FOR_PAYMENT",
      );
    });
  });

  describe("fail open: missing data or no connection never holds a car", () => {
    it.each<[string, Partial<GateInput>]>([
      ["no exit details at all", { exit: undefined }],
      ["amount not provided", { exit: {} }],
      ["amount null", { exit: { amountDueCents: null } }],
      ["amount NaN", { exit: { amountDueCents: NaN } }],
      ["amount negative", { exit: { amountDueCents: -5 } }],
      ["amount fractional", { exit: { amountDueCents: 1.5 } }],
    ])("%s -> opens with a data alert", (_n, over) => {
      const d = exit(over);
      expect(summary(d)).toEqual(["OPEN", "AMOUNT_UNKNOWN"]);
      expect(d.alerts).toEqual(["DATA_MISSING_AT_EXIT"]);
    });

    it.each(["knownOnly", "openAll"] as const)(
      "offline (%s): opens, charged on reconnect",
      (offlinePolicy) => {
        const d = exit({ online: false, plateKnown: false }, settings({ offlinePolicy }));
        expect(summary(d)).toEqual(["OPEN", "OFFLINE_EXIT"]);
        expect(d).toMatchObject({ charge: "ON_RECONNECT", alerts: ["OFFLINE_EXIT_UNVERIFIED"] });
      },
    );
  });

  it("ignores unpaid notices at exit", () => {
    expect(
      summary(
        exit(
          { hasUnpaidNotices: true, hasValidPass: true },
          settings({ unpaidNoticeAction: "deny" }),
        ),
      ),
    ).toEqual(["OPEN", "VALID_PASS"]);
  });
});

describe("SAFETY invariants over every combination of inputs", () => {
  it("an exit is NEVER denied", () => {
    for (const d of allCombinations("exit")) expect(d.action).not.toBe("DENY");
  });

  it("an exit is held only for an online, unblocked, non-exempt, pass-less, credit-less visit with a positive known balance outside the exit grace", () => {
    let holds = 0;
    for (const { input, decision } of allCombinationsWithInput("exit")) {
      const amount = input.exit?.amountDueCents;
      const shouldHold =
        input.online &&
        !input.isBlocked &&
        !input.hasExemption &&
        !input.hasValidPass &&
        !input.hasCreditOrSavedPayment &&
        typeof amount === "number" &&
        amount > 0 &&
        !(input.exit?.paidUntil !== undefined && input.now <= input.exit.paidUntil + min(15));
      expect(decision.action === "HOLD_FOR_PAYMENT").toBe(shouldHold);
      if (decision.action === "HOLD_FOR_PAYMENT") {
        holds++;
        expect(decision.attendantCanOverride).toBe(true);
        expect(decision.amountDueCents).toBe(amount);
      }
    }
    expect(holds).toBeGreaterThan(0);
  });

  it("the decision cannot depend on the operator's subscription: it is not an input", () => {
    // Extra, unknown fields (e.g. a stray subscription status) must change nothing.
    const clean = exit();
    const polluted = decideGate(
      {
        ...base,
        direction: "exit",
        exit: { amountDueCents: 300 },
        subscriptionStatus: "pastDue",
        adminReadOnly: true,
      } as GateInput,
      settings(),
    );
    expect(polluted).toEqual(clean);
  });

  it("every decision carries a reason for the audit log", () => {
    for (const d of [...allCombinations("entry"), ...allCombinations("exit")]) {
      expect(typeof d.reason).toBe("string");
      expect(d.reason.length).toBeGreaterThan(0);
    }
  });

  it("only HOLD and DENY ask for an attendant override, and an OPEN needs none", () => {
    for (const d of [...allCombinations("entry"), ...allCombinations("exit")]) {
      expect(d.attendantCanOverride).toBe(d.action !== "OPEN");
    }
  });
});

// --- exhaustive input generation -----------------------------------------------------------------

function* inputs(direction: "entry" | "exit"): Generator<GateInput> {
  const bools = [false, true];
  const exits: GateInput["exit"][] =
    direction === "entry"
      ? [undefined]
      : [
          undefined,
          {},
          { amountDueCents: null },
          { amountDueCents: 0 },
          { amountDueCents: 300 },
          { amountDueCents: 300, paidUntil: NOW - min(10) }, // inside the grace
          { amountDueCents: 300, paidUntil: NOW - min(60) }, // outside the grace
        ];
  for (const online of bools)
    for (const isBlocked of bools)
      for (const hasExemption of bools)
        for (const hasValidPass of bools)
          for (const hasCreditOrSavedPayment of bools)
            for (const hasUnpaidNotices of bools)
              for (const plateKnown of bools)
                for (const e of exits)
                  yield {
                    direction,
                    now: NOW,
                    online,
                    isBlocked,
                    hasExemption,
                    hasValidPass,
                    hasCreditOrSavedPayment,
                    hasUnpaidNotices,
                    plateKnown,
                    ...(e !== undefined && { exit: e }),
                  };
}

function* allSettings(): Generator<GateSettings> {
  for (const blockedPlateAction of ["deny", "allowWithAlert"] as const)
    for (const unpaidNoticeAction of ["allowWithReminder", "deny"] as const)
      for (const offlinePolicy of ["knownOnly", "openAll"] as const)
        yield { blockedPlateAction, unpaidNoticeAction, offlinePolicy, exitGraceMinutes: 15 };
}

function* allCombinationsWithInput(direction: "entry" | "exit") {
  for (const s of allSettings())
    for (const input of inputs(direction)) yield { input, decision: decideGate(input, s) };
}

function* allCombinations(direction: "entry" | "exit") {
  for (const { decision } of allCombinationsWithInput(direction)) yield decision;
}
