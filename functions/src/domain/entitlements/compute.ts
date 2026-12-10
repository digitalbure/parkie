import { DAY_MS } from "../time";
import { PLAN_DEFINITIONS, PLAN_RANK, availability } from "./plans";
import {
  MODULES,
  type Entitlements,
  type LimitResource,
  type LimitValue,
  type Module,
  type Plan,
  type Subscription,
  type SubscriptionIssue,
} from "./types";

/** §2.2: non-payment gets a 14-day grace period, then the admin goes read-only. */
export const NON_PAYMENT_GRACE_DAYS = 14;
/** §2.2: trials last 30 days on Professional. */
export const TRIAL_DAYS = 30;

export function trialEndsAt(trialStartedAt: number): number {
  return trialStartedAt + TRIAL_DAYS * DAY_MS;
}

/**
 * The computed entitlements record for an operator (§2.2 "computed entitlements record").
 *
 * A module is on when the plan includes it, or when the operator bought it as an add-on AND the plan
 * offers that add-on. Billing state only ever affects the ADMIN (read-only after the grace period);
 * no module is switched off for non-payment, so live operations and gates keep working.
 */
export function computeEntitlements(sub: Subscription, now: number): Entitlements {
  const def = PLAN_DEFINITIONS[sub.plan];
  const purchased = new Set(sub.addOns);

  const modules = {} as Record<Module, boolean>;
  for (const m of MODULES) {
    const a = availability(sub.plan, m);
    modules[m] = a === "included" || (a === "addOn" && purchased.has(m));
  }

  const lanes = modules.gatedCarPark ? Math.max(0, Math.floor(sub.gateLanes ?? 0)) : 0;
  const limits: Record<LimitResource, LimitValue> = { ...def.limits, lanes };

  const graceEndsAt =
    sub.status === "pastDue" && sub.pastDueSince !== undefined
      ? sub.pastDueSince + NON_PAYMENT_GRACE_DAYS * DAY_MS
      : undefined;

  return {
    operatorId: sub.operatorId,
    plan: sub.plan,
    modules,
    limits,
    support: def.support,
    adminReadOnly: graceEndsAt !== undefined && now > graceEndsAt,
    ...(graceEndsAt !== undefined && { billingGraceEndsAt: graceEndsAt }),
  };
}

/** `hasModule(entitlements, module)`: the check every Cloud Function and rule makes. */
export function hasModule(entitlements: Entitlements, module: Module): boolean {
  return entitlements.modules[module] === true;
}

/** False once the non-payment grace has passed: admin writes must be refused. */
export function canWriteAdmin(entitlements: Entitlements): boolean {
  return !entitlements.adminReadOnly;
}

/** Problems with a subscription record, reported when it is saved. Empty = consistent. */
export function validateSubscription(sub: Subscription): SubscriptionIssue[] {
  const issues: SubscriptionIssue[] = [];
  for (const m of new Set(sub.addOns)) {
    const a = availability(sub.plan, m);
    if (a === "unavailable") {
      issues.push({
        code: "ADD_ON_UNAVAILABLE",
        module: m,
        message: `${m} is not available on the ${sub.plan} plan`,
      });
    } else if (a === "included") {
      issues.push({
        code: "ADD_ON_ALREADY_INCLUDED",
        module: m,
        message: `${m} is already included in the ${sub.plan} plan`,
      });
    }
  }
  if (sub.gateLanes !== undefined && (!Number.isSafeInteger(sub.gateLanes) || sub.gateLanes < 0)) {
    issues.push({
      code: "INVALID_LANES",
      message: "gateLanes must be a non-negative whole number",
    });
  } else if ((sub.gateLanes ?? 0) > 0 && !sub.addOns.includes("gatedCarPark")) {
    issues.push({
      code: "LANES_WITHOUT_ADD_ON",
      module: "gatedCarPark",
      message: "gate lanes require the gatedCarPark add-on",
    });
  }
  if (sub.status === "pastDue" && sub.pastDueSince === undefined) {
    issues.push({
      code: "PAST_DUE_WITHOUT_DATE",
      message: "a pastDue subscription needs pastDueSince",
    });
  }
  return issues;
}

export interface PlanChange {
  kind: "upgrade" | "downgrade" | "none";
  /** UTC epoch ms at which the new plan applies. */
  effectiveAt: number;
  /** Upgrades are charged pro-rata for the rest of the period. */
  prorated: boolean;
}

/** §2.2: upgrades take effect immediately (prorated); downgrades at the next billing period. */
export function planChange(
  current: Plan,
  next: Plan,
  now: number,
  currentPeriodEnd: number,
): PlanChange {
  if (PLAN_RANK[next] > PLAN_RANK[current])
    return { kind: "upgrade", effectiveAt: now, prorated: true };
  if (PLAN_RANK[next] < PLAN_RANK[current]) {
    return { kind: "downgrade", effectiveAt: currentPeriodEnd, prorated: false };
  }
  return { kind: "none", effectiveAt: now, prorated: false };
}
