# Integration Verification Record

Update this file during Phase 0 and before production.

| Date | Market | Capability | Status | Evidence URL / artifact | Notes |
|---|---|---|---|---|---|
| 2026-12-16 | Global | Muse browser and background tasks | Product-documented | https://ai.meta.com/muse | Does not establish external API |
| 2026-12-16 | ID/US | TikTok Content Posting API | Product-documented; account approval conditional | https://developers.tiktok.com/docs/en/content-posting-api-overview | Scope and audit required |
| 2026-12-16 | ID/US | TikTok Shop Affiliate APIs | Product-documented; access conditional | https://partner.tiktokshop.com/docv2/page/affiliate-integration | App category, scopes and creator authorization matter |
| TBD | ID | Creator eligibility | Not verified for owner's account | | |
| TBD | US | Creator eligibility | Not verified for owner's account | | |
| TBD | ID | Affiliate product discovery and commission fields | Not verified for owner's app | | |
| TBD | US | Affiliate product discovery and commission fields | Not verified for owner's app | | |
| TBD | ID/US | Shoppable product attachment through publishing API | Not verified | | Treat separately from video posting |
| TBD | ID/US | Affiliate order/commission analytics | Not verified | | Verify attribution window and fields |
| TBD | Global | Muse connector/API integration | Not verified | | Do not assume callable endpoint |
| 2026-12-16 | Global | Muse custom connectors / MCP / developer connector platform | Secondary sources only; not confirmed in Meta docs | https://www.meta.com/help/superintelligence/1687253048996149/ ; https://parallel.ai/articles/meta-muse-custom-integrations | If confirmed, Muse would call our API with a read-only `operator_agent` key. We never call Muse. |
| 2026-12-16 | ID/US | Product anchor / affiliate link via Content Posting API | No evidence found; treated as `not_supported` | https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post | Anchors are created in Seller Center / Ads Manager / in-app |
| 2026-12-16 | ID/US | Unaudited Direct Post limits | Product-documented | https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post | Private accounts only; max 5 posting users per 24 h |
| 2026-12-16 | ID/US | App-added promotional overlays | Product-documented restriction; applicability to our renders needs policy review | https://developers.tiktok.com/docs/en/content-sharing-guidelines | Compliance returns `review` for on-screen promotional overlays |
| TBD | ID | Affiliate API portal (TikTok Shop by Tokopedia / Partner Center merge) | Not verified | https://developer.tokopedia.com/news/toko-ttspc0 | |
| 2026-12-16 | Global | n8n 2.49.9 workflow import and execution against the local API | **Pending** | `n8n/workflows/*.json` | Image pull blocked by the Docker Hub rate limit (`podman login docker.io`). The exports pass static checks against the spec and smoke-tested API calls; import, credential linking and execution are unverified. |
| 2026-12-16 | Global | Telegram notifications via n8n | **Pending** | `n8n/README.md` | Needs the owner's bot token and chat id; depends on the n8n row above. |
| 2026-12-16 | macOS/Podman | n8n container reaching the host API at `host.containers.internal` | Verified | Phase 7 check: container `wget` → host API bound to 127.0.0.1 returned `/v1/health` ok | Podman forwards the host gateway to host loopback |
