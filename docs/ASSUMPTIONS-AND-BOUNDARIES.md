# Assumptions, Verification and Integration Boundaries

Checked against public documentation on 2026-12-16. Re-check before production because provider rules and access can change.

## Verified capabilities

### Meta Muse
Meta's public product page describes Muse as a personal AI agent with a persistent secure VM/browser, connected apps, multi-step task execution and background work. It also describes user control and approval for important actions.

This verifies the product-level capabilities, not a developer API contract.

Source: https://ai.meta.com/muse  
Browser help: https://www.meta.com/help/superintelligence/2124746764949121/

### TikTok Content Posting API
Official docs describe:
- Direct Post and Upload-to-draft modes.
- `video.publish` for direct publishing.
- `video.upload` for draft uploads.
- user authorization and app approval.
- creator-info query and creator-facing controls for Direct Post.
- private-only restrictions before app audit.
- rate/daily limits and media/domain requirements.

Sources:
- https://developers.tiktok.com/docs/en/content-posting-api-overview
- https://developers.tiktok.com/docs/en/content-posting-api-get-started
- https://developers.tiktok.com/docs/en/content-posting-api-get-started-upload-content

### TikTok Shop Affiliate APIs
Official Partner Center documentation describes affiliate API solutions for sellers, creator affiliates and partners, with app registration, scopes and creator authorization requirements. Some operations require an existing collaboration relationship.

Source: https://partner.tiktokshop.com/docv2/page/affiliate-integration

### US creator eligibility
TikTok Shop US publishes a creator eligibility policy. The actual account must be checked against the current policy and in-product onboarding flow.

Source: https://seller-us.tiktok.com/university/essay?identity=1&knowledge_id=6939143037667118

## Conditional capabilities

These must be confirmed in the user's own developer/partner console:
- creator affiliate API scopes and access for each market
- product search and commission fields
- creator authorization and account market selection
- ability to create affiliate links
- affiliate order/commission reporting
- Content Posting API app approval
- `video.publish` or `video.upload` scope approval
- successful Content Posting API audit
- ability to attach product/shopping anchor to a published post
- webhook availability and event coverage
- media domain verification

## Not assumed / do not implement as fact

- Muse can be invoked as an API by n8n.
- Muse exposes a public webhook or MCP endpoint.
- TikTok Shop creator affiliate API is universally available in all regions/accounts.
- Content Posting API automatically creates a TikTok Shop product anchor.
- views, orders and commission are all available from one API.
- browser automation may bypass an unavailable or denied API.
- a US creator account can operate from any country or location.
- product listings can be scraped lawfully or reliably from public pages.

## Phase 0 verification checklist

For each market, record screenshots/export or official documentation evidence for:
1. creator account eligibility and market selection
2. app category and developer/partner registration
3. exact approved API scopes
4. creator authorization success
5. product search endpoint and response fields
6. commission/affiliate link endpoint and response fields
7. order/commission analytics endpoint and attribution definitions
8. Content Posting API access and audit state
9. product attachment/shoppable workflow
10. media hosting and domain verification requirements

Store findings in `docs/verification-record.md` before enabling live provider adapters.

## Safe default

`PUBLISH_MODE=disabled`. Use mock adapters until capability evidence exists. Move to draft mode only after successful authorization and tests. Direct mode requires explicit owner enablement and all platform gates to pass.
