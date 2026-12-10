/**
 * Plans, modules and limits (§2.2, ADR 0004). Entitlements decide what a customer has PAID for and
 * are enforced server-side on every function and rule. Remote Config feature flags are a separate
 * rollout mechanism and never grant paid access.
 */

export const PLANS = ["starter", "professional", "enterprise"] as const;
/** `enterprise` is the "Enterprise / Municipal" column. */
export type Plan = (typeof PLANS)[number];

export const MODULES = [
  /** Driver payments, sessions, reminders, Officer app with plate recognition, Book Now, basic dashboard. */
  "core",
  /** Delayed Booking & advanced enforcement policies. */
  "advancedEnforcement",
  "basicPermits",
  /** Scheduled, visitor and validation passes & tenant sub-accounts. */
  "advancedPasses",
  /** Boom gates, per lane. */
  "gatedCarPark",
  "fleetAccounts",
  /** Parking credit wallet. "Included once launched": launch timing is a rollout flag, not an entitlement. */
  "parkingCredit",
  "advancedAnalytics",
  "ussdSms",
  "paperNotices",
  /** RFID stickers & readers (phase 2). */
  "rfid",
  "partnerApi",
  "whiteLabel",
] as const;
export type Module = (typeof MODULES)[number];

/** How a plan offers a module: in the price, as a paid add-on, or not at all. */
export type Availability = "included" | "addOn" | "unavailable";

export type SupportTier = "standard" | "business" | "priority24x7";

export type LimitValue = number | "unlimited";

export type LimitResource = "sites" | "bays" | "officers" | "lanes";

export interface PlanLimits {
  sites: LimitValue;
  bays: LimitValue;
  officers: LimitValue;
}

export interface PlanDefinition {
  plan: Plan;
  modules: Record<Module, Availability>;
  limits: PlanLimits;
  support: SupportTier;
}

/**
 * `trialing`: a 30-day trial on Professional (the subscription's plan is then professional).
 * `pastDue`: a payment failed; see `pastDueSince`. When a trial ends or a subscription is cancelled
 * is a billing-service concern: the design doc does not define it, so it is not modelled here.
 */
export type SubscriptionStatus = "trialing" | "active" | "pastDue";

export interface Subscription {
  operatorId: string;
  plan: Plan;
  /** Purchased add-ons. Ones the plan does not offer are ignored (and reported by validation). */
  addOns: readonly Module[];
  /** Boom-gate lanes purchased (the gatedCarPark add-on is priced per lane). */
  gateLanes?: number;
  status: SubscriptionStatus;
  /** UTC epoch ms of the first failed payment; set when status is pastDue. */
  pastDueSince?: number;
}

export interface Entitlements {
  operatorId: string;
  plan: Plan;
  modules: Record<Module, boolean>;
  limits: Record<LimitResource, LimitValue>;
  support: SupportTier;
  /**
   * After the 14-day non-payment grace the ADMIN becomes read-only. Operations (sessions, notices,
   * officers, gates, exits) are never stopped for billing reasons.
   */
  adminReadOnly: boolean;
  /** When the non-payment grace ends (set while pastDue). */
  billingGraceEndsAt?: number;
}

export interface SubscriptionIssue {
  code:
    | "ADD_ON_UNAVAILABLE"
    | "ADD_ON_ALREADY_INCLUDED"
    | "LANES_WITHOUT_ADD_ON"
    | "INVALID_LANES"
    | "PAST_DUE_WITHOUT_DATE";
  module?: Module;
  message: string;
}
