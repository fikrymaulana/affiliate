# Phase 3 — Provider Adapter Framework

Implement interfaces described in `docs/INTEGRATION-CONTRACTS.md`:
- AffiliateMarketplaceProvider
- PublishingProvider
- AnalyticsProvider
- MediaGenerationProvider

Create deterministic mock providers and contract tests first.

For TikTok:
- verify exact API reference, app category, scopes, market and creator authorization before implementation.
- do not guess endpoints or response fields.
- store capability status and evidence URL.
- unsupported capability must return `not_supported` or `unknown`, not fake data.
- implement token storage through a secret reference/encryption abstraction.
- never log tokens.

For Muse:
- do not implement a fictitious API client.
- document any real connector only after it is visible and verified in the user's Muse environment.
- keep `MuseBridge` optional and disabled by default.

Acceptance:
- mock adapters pass contract tests.
- capability matrix endpoint works.
- integration tests cover unauthorized, unsupported, rate-limit and transient failures.
