# Changelog

All notable changes to `@getvatly/fluent` are documented here.
This project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Alpha releases before 1.0.0 could include breaking changes.

## [1.0.0] - 2027-01-02

The first stable release, at parity with vatly-fluent-php. From here on, minor
and patch releases don't break code that uses the public API. Fluent 1.0
requires `@getvatly/sdk` 1.0 or later as a peer.

### Fixed

- The webhook-call log no longer keeps a customer's email and name from a
  customer event such as `customer.newsletter_consent_given`: `retained` and
  `redactWebhookEvent()` now also redact a customer object's top-level `email`
  and `name`, as fluent-php does. A top-level `name` on other resources, such as
  plans and products, is kept.
- `order.chargeback_completed` upserts the chargeback when `chargebacks` is
  wired, like `order.chargeback_received` and `order.chargeback_reversed`. It is
  stored with `@getvatly/sdk` 1.0.

### Added

- `vatly.subscription(id)` acts on a subscription by its id alone. `model()`
  returns the stored record once swap, resume or sync has saved to it, and
  null while the subscription is not stored; `state()` throws
  `IncompleteInformationError` while there is no record. Passing a record works
  as before and keeps `model()` typed as `LocalSubscription`.
- Typed errors, all subclasses of `FluentError`: `IncompleteWiringError`
  (`dependency`), `IncompleteInformationError` (`fields`), `InvalidInputError`
  and `CustomerAlreadyBoundError` (`hostCustomerId`, `attemptedVatlyCustomerId`,
  `existingVatlyCustomerId`, `existingHostCustomerId`).
- `WebhookCalls.process(event, work, retained)` receives a third argument: the
  verified envelope with personal data redacted, for the webhook-call log. Every
  string in the object's `customerDetails`, `billingAddress`, `shippingAddress`
  and `mandate` becomes `"[redacted]"`, as fluent-php's `WebhookCallRedactor`
  does. Retain `retained` instead of `event`. Existing two-argument
  implementations keep compiling. `redactWebhookEvent()`, `REDACTED` and
  `PERSONAL_FIELDS` are exported.
- `subscriptionEndsAt(subscription)`, the rule Fluent uses for `endsAt`.
- Docs: a complete Postgres webhook driver with one transaction per event,
  `withBillingAddress()` in Checkouts, and the typed errors in Configuration.

### Changed

- `webhookProcessor()` no longer throws when `webhookSecret` is missing. A
  missing, empty or blank secret refuses each delivery in `handle()` instead,
  before anything is stored. With `@getvatly/sdk` 1.0 the error is
  `VatlyWebhookSecretNotConfiguredError`, so the route can answer 503 and Vatly
  retries, as the Webhooks route example does; earlier SDKs report it as an
  invalid signature.
- `subscription.updateBilling()` throws `IncompleteInformationError` instead of
  a plain `Error` when a redirect URL is missing; its `fields` names which.
- `cancel()` is documented as ending the subscription at the end of the billing
  period, as the API does.

### Fixed

- A subscription in its grace period no longer looks ended at the moment of
  cancellation. Webhook reactions and `sync()` set `endsAt` to `endedAt`; while
  canceled but paid for, to `renewedUntil`, else `nextRenewalAt`, like
  vatly-api-php. A canceled subscription without `endedAt` ends at
  `canceledAt`. `state()` now reports `onGracePeriod` until the paid period ends.
- Every subscription webhook after `subscription.started` writes the whole signed
  snapshot, so `renewedUntil`, `nextRenewalAt`, `trialUntil`, `status` and the
  rest of `LocalSubscription` stay current. Only cancellation, grace-completion and resume events write the
  cancellation fields (`endsAt`, `canceledAt`, `endedAt`, `cancellationReason`),
  as in fluent-php, so a late or retried snapshot can neither give an ended
  subscription its access back nor cancel a resumed one.
  A null mandate on a billing event still leaves the stored mandate unchanged.

### Dependencies

- The `@getvatly/sdk` peer range is `^1.0.0`; development and tests run on
  1.0.0. To upgrade from an SDK alpha, follow the SDK's `UPGRADE-1.0.md`. With SDK 1.0,
  `order.reversedSubtotal()`, `refundableSubtotal()`, `discountAmount()` and the
  reversal predicates count in the currency's own minor unit (a JPY amount is
  no longer multiplied by 100) and keep the sign of negative amounts on credit
  orders, with no change in Fluent.

## 0.1.0-alpha.6

### Added

- `order.discounts()`, `order.hasDiscount()` and `order.discountAmount()` on the
  order handle: the order's discounts, whether it has any, and what they take
  off excluding taxes, as a bigint in minor units. Each line's share stays on
  `line.discounts` from `order.lines()`. An unknown `discountType` is passed
  through as is.

### Changed

- `order.paid` and `order.payment_failed` handling stores order and line
  `discounts` as empty lists when a delivery signed before orders carried
  discounts omits them.

### Dependencies

- The `@getvatly/sdk` peer dependency is now the range `^0.3.0-alpha.6` instead
  of exactly `0.3.0-alpha.6`, so installing the latest SDK alongside Fluent no
  longer fails with `ERESOLVE`. Development and tests run on `0.3.0-alpha.8`.

## 0.1.0-alpha.5

### Added

- `withPercentageDiscount(percentage, description?)` and
  `withAmountDiscount(amount, description?)` on the checkout and subscription
  builders add a checkout discount. It reduces each product's first payment,
  after the trial for a subscription on trial. A string amount is in EUR, on the
  products' tax basis. Each call adds one; Vatly takes one per checkout for now
  and answers a second with `422`. `discounts` in `create()` overrides still win.
- `new Vatly({ api })` adds `getvatly/fluent/<version>` to the API client's
  User-Agent and `Vatly-Client-Info`, after the SDK's own token, with the SDK's
  `addVersionString()`. `FLUENT_VERSION` exports the version.

### Changed

- Requires `@getvatly/sdk` 0.3.0-alpha.6, which adds checkout and order
  discounts and `addVersionString()`.

## 0.1.0-alpha.4

### Changed

- The webhook processor refuses a webhook whose `testmode` differs from the API
  key's mode, before anything is stored. It throws the new
  `WebhookModeMismatchError`, which extends the SDK's
  `VatlyInvalidSignatureError`, so handlers that catch that error refuse it too.

### Dependencies

- Requires `@getvatly/sdk@0.3.0-alpha.5` as an exact peer dependency, unchanged
  from 0.1.0-alpha.3.

## 0.1.0-alpha.3

### Added

- Refunds carry `metadata`, the metadata sent when the refund was created, or
  null when none was sent. Stored refunds from `refund.*` webhooks always have
  the field; deliveries signed before it existed are stored with `null`.

### Changed

- Checkout and customer creation reject metadata the API would refuse (a
  non-string value, more than 50 keys, a key over 40 characters or a value over
  500 characters) with a `FluentError` before sending the request. The API
  answers these with `422` now, so no request that succeeded before is affected.
- A checkout `products[].trialDays` below 1 passed through `withItems` is
  rejected by the SDK with a `RangeError` before sending. `withTrialDays` and
  `withTrialEndsAt` already required at least one day.

### Dependencies

- Requires `@getvatly/sdk@0.3.0-alpha.5` as an exact peer dependency; upgrade both
  packages together.

## 0.1.0-alpha.2

### Added

- Order lines are typed with `relatedResources.subscriptionId`, the subscription
  a signup, renewal or immediate-update line belongs to. `relatedResources` is
  null on historical and unrelated lines, and may be absent from older payloads.
  `subscriptionId` is null while a signup's subscription is not yet available.
  `productType` and `productId` keep their meaning: signup lines still reference
  the plan. Persisted `order.paid` orders and `vatly.order(id).lines()` carry the
  field. The [orders guide](docs/Orders.md#link-order-lines-to-subscriptions)
  shows how to read it.

### Dependencies

- Requires `@getvatly/sdk@0.3.0-alpha.4` as an exact peer dependency; upgrade both
  packages together.

## 0.1.0-alpha.1

### Added

- Framework-agnostic TypeScript port of `vatly/vatly-fluent-php`, with checkout
  and subscription builders, customer bindings, and customer/order/subscription
  handles. See `PORTING.md` for upstream revision and deliberate adaptations.
- Host-owned persistence contracts and signature-verified webhook processing,
  with transactional deduplication, built-in reactions, and event dispatch.
- SDK escape hatch, typed catalogue access, and permission-sensitive test helpers.
- ESM/CommonJS exports and matching TypeScript declarations, with no additional
  HTTP client or runtime dependencies beyond the SDK peer.
- Usage and integration documentation, tests, Node 20/22/24 CI, and staged npm
  publishing with provenance and mandatory maintainer approval.

### Dependencies

- Requires the published `@getvatly/sdk@0.3.0-alpha.2` as an exact peer dependency;
  development uses the same registry version. No vendored SDK snapshot is needed.
