# Changelog

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: SemVer per app.

## [Unreleased]

### Added

- Repository scaffold: monorepo layout, CLAUDE.md, contributing guide, ADRs 0001–0004.
- Design document v1 (PDF) in `docs/design/`.
- Firebase config with deny-all Firestore and Storage rules, emulator setup.
- Cloud Functions TypeScript workspace with lint, tests and a health check.
- GitHub Actions CI, PR and issue templates, CODEOWNERS.
- Prerequisites guide and `scripts/check-prereqs.sh`.
- Domain core in `functions/src/domain/`: plate, money, pricing engine, enforcement policy, session and notice state machines, entitlements and gate decision. Pure TypeScript with table-driven tests; Firebase imports are forbidden there by lint.
- Payments and sessions: server-priced checkout, idempotent payment confirmation that starts the session, signed sandbox provider callbacks, Cloud Tasks reminder and expiry jobs (`docs/payments-and-sessions.md`).
- Extend a running session and end it early with a refund of unused whole units: `extendParkingSession`, `endParkingSessionEarly`, versioned policy setting `refundOnEarlyEnd` (default off), stale-job protection on extension.
- Enforcement: `checkCarStatus` (server-computed status card, scan log) and `issueParkingNotice` (Book Now and first-offence warning with evidence, duplicate and policy rules, per-operator notice numbers) (`docs/enforcement.md`).
- Notices after issue: `payParkingNotice` (server-quoted penalty, idempotent payment confirmation), `disputeParkingNotice` (registered owner, within the window, attachments checked) and `decideNoticeDispute` (supervisor or admin, written reason, dispute clock pause) (`docs/notices-and-disputes.md`).
- Driver and vehicle registration: profile, add and release vehicles, manual identity and vehicle approval by a platform reviewer, plate-claim flags for a plate another account holds, notices and session records routed only to a verified vehicle, and an identity gate for a second session that is off by default and enforced atomically at payment confirmation (`docs/driver-registration.md`).
