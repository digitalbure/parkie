import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { healthStatus } from "./health";

// All functions run in the region closest to Fiji.
setGlobalOptions({ region: "australia-southeast1", maxInstances: 10 });

/** Liveness probe used by uptime checks and CI smoke tests. */
export const health = onRequest((_req, res) => {
  res.json(healthStatus());
});

// Payments and sessions: checkout, provider callback, session reminder/expiry jobs (design §11, §12).
export {
  createParkingCheckout,
  extendParkingSession,
  endParkingSessionEarly,
  paymentCallback,
  sessionJobs,
} from "./payments/firebase";

// Enforcement: check a car, Book Now and first-offence warning (design §7, §10).
export { checkCarStatus, issueParkingNotice } from "./enforcement/firebase";

// Notices after issue: pay the penalty, dispute, supervisor decision (design §10.2, §18.2).
export { payParkingNotice, disputeParkingNotice, decideNoticeDispute } from "./notices/firebase";

// Driver and vehicle registration, and the platform reviewer's decisions (design §4.1, §13.1).
export {
  registerDriverProfile,
  updateDriverProfile,
  requestIdentityCheck,
  addDriverVehicle,
  releaseDriverVehicle,
  reviewDriverIdentity,
  reviewDriverVehicle,
  reassignDriverVehicle,
  dismissPlateClaim,
} from "./registration/firebase";
