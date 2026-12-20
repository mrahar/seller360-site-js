# Changelog

All notable changes to this library are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/) and versions follow
[Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-20

### Added
- Product content requests (`send_content`): `client.listProductCommands()`
  and `client.postProductCommandResult()` for the new contract operations
  `listSiteProductCommands` and `postSiteProductCommandResult`, with types in
  `index.d.ts` (`ProductCommandRow`, `SiteProductContent`,
  `SiteVariantContent`, `SiteDimensions`).
- `Site` callback `onProductContent(rows)` and `site.runProductCommand()`:
  under `lock("product_command:<id>")` it posts `done` (key
  `pcmd-result-<id>`) or, on `Refusal`, `refused` (key `pcmd-refused-<id>`);
  `command_closed` counts as success.
- `ContentLimitError`, thrown before sending an answer over 100 products or
  500 variants (the API does not allow splitting one).
- `recover()` answers pending product commands (there is no webhook for them)
  and reports `productCommands` in its counts.
- `declare()` accepts `content`; `spec/site.yaml` updated to the new contract.
- Draft products made on request (`create_product`): `declare()` accepts
  `product_command`; `Site` callback `onCreateProduct(payload, command)`,
  which must be idempotent per command, returns `{product: {group, url},
  rows: [{key, id}]}` or throws `Refusal`. `runProductCommand()` dispatches by
  `action` (unknown actions are skipped) and posts with the same keys
  (`pcmd-result-<id>`, `pcmd-refused-<id>`); `recover()` runs both actions
  when their callbacks are set. `client.postProductCommandResult()` also takes
  the `{product, rows}` answer; types `CreateProductPayload`,
  `CreateProductVariant`, `CreatedProduct`, `CreatedProductAnswer`.

## [0.1.1] - 2026-12-19

### Fixed
- Recovery no longer skips a lost stock notice: only `recover()` moves
  `last_notice` (to each notice it read and applied in order); a notice
  applied from a webhook leaves it alone.
- An order command whose callback succeeded but whose report failed no longer
  calls `onOrderCommand` again: the command runs under
  `store.lock("command:<id>")`, `command_done:<id>` is stored after the
  callback, and a retry only finishes the reports with the same keys. The
  result is posted with the key `cmd-result-<status>-<command>`.
- `FileStore` no longer takes over a live lock after 30 s: a holder touches its
  lock file every 10 s (`refreshEvery`), a lock file is stale only when not
  touched for 10 minutes (`staleAfter`, was 30 s), and a holder removes only
  its own lock file.
- `FileStore` syncs its temporary state file before renaming it over the state
  file, and removes the temporary file when the write fails.
- `handleWebhook` checks for a duplicate, dispatches and marks the event seen
  under `store.lock("event:<id>")`, so two deliveries of the same event at
  once dispatch it only once.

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
