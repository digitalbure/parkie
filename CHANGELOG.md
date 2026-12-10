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
- Firestore security rules (tenant isolation by `operatorId`, role matrix, entitlement-gated modules) with
  emulator tests (`npm run test:rules`) and `docs/data-model.md`.
