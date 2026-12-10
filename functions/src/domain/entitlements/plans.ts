import type { Availability, Module, Plan, PlanDefinition } from "./types";

const I: Availability = "included";
const A: Availability = "addOn";
const X: Availability = "unavailable";

/** The §2.2 module matrix. Columns: Starter, Professional, Enterprise/Municipal. */
const MATRIX: Record<Module, readonly [Availability, Availability, Availability]> = {
  core: [I, I, I],
  advancedEnforcement: [A, I, I],
  basicPermits: [I, I, I],
  advancedPasses: [X, I, I],
  gatedCarPark: [X, A, A],
  fleetAccounts: [X, A, I],
  parkingCredit: [I, I, I],
  advancedAnalytics: [X, I, I],
  ussdSms: [A, A, I],
  paperNotices: [A, A, I],
  rfid: [X, A, A],
  partnerApi: [X, A, I],
  whiteLabel: [X, X, A],
};

const column = (i: 0 | 1 | 2): Record<Module, Availability> =>
  Object.fromEntries(
    (Object.keys(MATRIX) as Module[]).map((m) => [m, (MATRIX[m] as readonly Availability[])[i]]),
  ) as Record<Module, Availability>;

export const PLAN_DEFINITIONS: Record<Plan, PlanDefinition> = {
  starter: {
    plan: "starter",
    modules: column(0),
    limits: { sites: 1, bays: 100, officers: 2 },
    support: "standard",
  },
  professional: {
    plan: "professional",
    modules: column(1),
    limits: { sites: 3, bays: 500, officers: 10 },
    support: "business",
  },
  enterprise: {
    plan: "enterprise",
    modules: column(2),
    limits: { sites: "unlimited", bays: "unlimited", officers: "unlimited" },
    support: "priority24x7",
  },
};

/** Higher = bigger plan. Used to tell upgrades from downgrades. */
export const PLAN_RANK: Record<Plan, number> = { starter: 0, professional: 1, enterprise: 2 };

export function availability(plan: Plan, module: Module): Availability {
  return PLAN_DEFINITIONS[plan].modules[module];
}

/** Whether an operator on `plan` may buy `module` as an add-on. */
export function canPurchaseAddOn(plan: Plan, module: Module): boolean {
  return availability(plan, module) === "addOn";
}
