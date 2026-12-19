# Changelog

All notable changes to this library are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/) and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-19

### Added
- `Client`: bearer key, idempotency keys (generated once per call and reused on
  every retry; none on `POST /v1/site/availability`), retries with backoff on
  network errors and HTTP 429/502/503/504, `Retry-After` (capped at 60 s), typed
  errors (`ApiError`, `AuthenticationError`, `RateLimitError`, `ShortError`,
  `TransportError`).
- One method for each of the 21 operations of `spec/site.yaml`, with a contract test.
- `Site` helper: `syncRows`, `available` (optional cache), `holdCheckout`/`holdCart`,
  `confirm`, `ship`, `returnUnits`, `cancel`, `handleWebhook`, `applyStock`,
  `applyPrice`, `runCommand`, `recover` and `pushOrderHistory`.
- Webhook signature verification with secret rotation (`verifySignature`).
- `MemoryStore` and `FileStore`; `toSiteCurrency`.
- Hand-written TypeScript definitions (`index.d.ts`).
