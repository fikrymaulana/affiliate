# Integration Gaps

Date: 2026-12-16
Purpose: list every external dependency, separate what is **verified** from what is **assumed**, and define how each one is handled at this stage (no TikTok accounts, no Muse integration).

Evidence levels used below:
- **V-Official**: stated in the provider's own documentation.
- **V-Secondary**: reported by third-party or press sources only. Treat as a lead, not a fact.
- **Unverified**: no evidence found.
- **Contradicted**: evidence points the other way.

Nothing in this document authorizes building a live adapter. Live adapters require an entry in `docs/verification-record.md` with evidence from the owner's own developer/partner console.

---

## 1. Dependency inventory

| # | Dependency | Used for | Needed for MVP? | Stage-1 handling |
|---|---|---|---|---|
| 1 | TikTok Shop Affiliate APIs (Partner Center) | product discovery, commission, affiliate links, orders | No | `MockAffiliateProvider` + `ManualImportProvider` |
| 2 | TikTok for Developers: Content Posting API | draft upload / direct post | No | `MockPublishingProvider` (simulates all states incl. failures) |
| 3 | TikTok for Developers: Login Kit / OAuth | user authorization for #2 and analytics | No | Not built. Token storage abstraction only. |
| 4 | TikTok video metrics (Display API or similar) | views, likes, comments, shares | No | `MockAnalyticsProvider` + CSV import of owner exports |
| 5 | Tokopedia / TikTok Shop ID partner platform | ID-market shop/affiliate access | No | Not built. Verification task only. |
| 6 | Meta Muse | operator | No (per instructions) | No integration. Read-only report surface that any browser can view. |
| 7 | LLM / text generation provider | scripts, hooks, captions | Yes, mock is acceptable | `MockContentGenerationProvider` (deterministic templates) |
| 8 | Image / voice / video generation providers | assets | No | `MockMediaProvider` (test patterns, silent/tts-free audio) |
| 9 | FFmpeg | rendering | Yes | Local binary in worker image. No external dependency. |
| 10 | Object storage (S3-compatible) | media | Yes | Local filesystem adapter, then MinIO in compose |
| 11 | Notification channel | owner alerts | Yes, any one | Owner decision. Log-only adapter until then. |
| 12 | n8n | scheduling / notifications | Yes | Already in compose. Self-hosted, no external dependency. |

---

## 2. TikTok Content Posting API

### 2.1 Verified (V-Official)
Sources: [Content Posting API overview](https://developers.tiktok.com/docs/en/content-posting-api-overview), [Get started](https://developers.tiktok.com/docs/en/content-posting-api-get-started), [Direct Post reference](https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post), [Upload reference](https://developers.tiktok.com/docs/en/content-posting-api-reference-upload-video), [Content Sharing Guidelines](https://developers.tiktok.com/docs/en/content-sharing-guidelines)

- Two modes:
  - **Direct Post** (scope `video.publish`)
  - **Upload** to the creator's inbox as a draft (scope `video.upload`). The creator finishes and posts inside the TikTok app.
- Direct Post requires querying `/creator_info/query/`. The `privacy_level` you send must be one of the `privacy_level_options` that endpoint returns.
- **Unaudited clients:**
  - Posts are restricted to private visibility.
  - Posting to a public account is blocked at `/publish/video/init/` (`unaudited_client_can_only_post_to_private_accounts`).
  - At most 5 users may post per 24 h, and those accounts must be private.
- An audit lifts the private-only restriction.
- A daily active-publishing-user quota exists (`reached_active_user_cap`).
- A per-creator daily post cap exists and is shared across all API clients. Guidelines give it as "around 15/day", but **don't hardcode it**. Read it from errors and responses.
- Apps must let users disclose **commercial content**, and that setting is **off by default**.
- The Content Sharing Guidelines say apps should not superimpose brand names, logos, watermarks, promotional branding, links or promotional text onto shared content.

### 2.2 Limitations that affect our design
| Limitation | Design consequence |
|---|---|
| No documented way to attach a TikTok Shop product / affiliate anchor through this API. Anchors are created in Seller Center / Ads Manager or in-app, and the help centre says the Ads anchor is US-only and moderated. **(Contradicted** for "API can attach product".) | A post made through this API is **not shoppable** by itself. Model `affiliate_product_association` as a separate capability whose status stays `not_supported` until there is evidence otherwise. In draft mode, the realistic workflow is that the creator adds the product link in-app when finishing the draft. That is the "supported owner workflow" from PRD §11, represented by `awaiting_creator_action`. |
| Unaudited means private-only, with a 5-user cap. | Direct mode is useless for business until audited. Draft mode is the first realistic real mode. |
| The guidelines discourage app-added promotional text, links and watermarks. | **Open question for legal/policy review**: does our renderer burning on-screen CTA text ("link in bio", price, "shop now") into the video count as "app-superimposed promotional text"? Until resolved, the compliance engine should flag on-screen promotional overlays with `review` when the target is a TikTok publication. |
| Commercial-content disclosure must be user-controllable and off by default. | The publishing UI/flow must surface it. For affiliate content our compliance rule requires it to be on. The creator still sets it, but we block if they haven't. |
| `PULL_FROM_URL` requires a verified domain. `FILE_UPLOAD` (chunked) does not. | Prefer `FILE_UPLOAD` so object storage can stay private (A-11). |
| Media specs, rate limits and caps change. | Never hardcode them. Validate against current docs when building the live adapter (PRD §8 already says this). |

### 2.3 Unverified, to check in the owner's developer console
- Whether Content Posting API apps can be approved for the owner's entity, and which regions are supported, especially ID.
- AI-generated-content labelling field in post requests. I found no official confirmation that one exists. Don't assume it. TikTok's community rules on labelling realistic AI content still apply either way.
- Exact Direct Post rate limits per endpoint.

---

## 3. TikTok Shop Affiliate APIs

### 3.1 Verified (V-Official)
Source: [TikTok for Developers blog: TikTok Shop affiliate APIs launch](https://developers.tiktok.com/blog/2024-tiktok-shop-affiliate-apis-launch-developer-opportunity); [Partner Center affiliate integration](https://partner.tiktokshop.com/docv2/page/affiliate-integration); Seller Center help ([open collaborations](https://ads.tiktok.com/resources/help/article/about-open-collaborations-in-seller-center))

- Affiliate APIs exist for seller, creator and partner use cases. They include:
  - finding products with **open collaborations** by category, commission rate and keywords
  - generating **affiliate product promotion links**
  - searching and retrieving **affiliate orders**
- Access depends on app category, scopes and creator authorization. Some operations require an existing collaboration.
- Commission is set by the seller per collaboration. A *target* collaboration rate overrides the *open* rate. Our `CommissionTerms` model therefore has to record collaboration type and must never assume one commission per product.
- The Partner Center changelog treats APIs older than version `202309` as legacy.

### 3.2 Limitations and unknowns
| Item | Status | Consequence |
|---|---|---|
| Creator-side access for an individual creator (vs an approved partner/agency app) | Unverified | The owner may need to register as a partner app or work through an approved partner. |
| US availability | V-Secondary: third-party partners describe their affiliate tooling as US-only | Plan for US to be the first market where real affiliate data is possible. |
| **Indonesia** availability | Unverified | ID operates as **TikTok Shop by Tokopedia**. The integrated Seller Center launched in June 2025, and Tokopedia's developer portal is merging accounts with the TikTok Shop Partner Center. ([Tokopedia dev news](https://developer.tokopedia.com/news/toko-ttspc0), [Tokopedia blog](https://www.tokopedia.com/blog/tokopedia-and-tiktok-shop-seller-center-officially-launches-)) No ID-specific creator affiliate API documentation was found. |
| Regulatory context, ID | Background: re-verify | Indonesia restricted transactions on social-media platforms in 2023 (Permendag 31/2023). TikTok Shop's ID operations resumed through Tokopedia. Rules can shift, so the compliance policy for ID should carry a source and effective date. |
| Field-level response schemas (demand/sales indicators, ratings) | Unverified | The `demand` score component stays `unknown` until a real field is confirmed. **Don't derive demand from anything we aren't authorized to read.** |
| Webhooks for affiliate events | V-Official changelog mentions "beta" affiliate webhooks | Don't build until scopes are granted. Checklist item "validate webhook signatures" stays N/A until then. |
| Attribution windows / settlement timing | Unverified | Analytics stores raw windows. CVR/EPC are only computed over matching windows. |
| Third-party scrapers (Apify etc.) | Exist; **out of bounds** | Banned by PRD §3 and README. They won't be used, even as a "temporary" source. |

---

## 4. Meta Muse

### 4.1 Verified (V-Official, as cited in the spec)
Sources: [ai.meta.com/muse](https://ai.meta.com/muse), [Muse browser help](https://www.meta.com/help/superintelligence/2124746764949121/), [How Muse works with Connectors](https://www.meta.com/help/superintelligence/1687253048996149/)

- A personal AI agent with a persistent VM/browser, connected apps (connectors), multi-step and background tasks, and user approval for important actions.
- Meta's help centre has a "How Muse works with Connectors" article. Built-in connectors are named in Meta's small-business announcement (for example Slack, Notion, Shopify, Stripe).

### 4.2 New since the spec was written (V-Secondary only; **not confirmed against Meta docs**)
- **Custom connectors**: several sources say users can create connectors to arbitrary APIs or MCP servers, with credentials kept in a secure store ([parallel.ai](https://parallel.ai/articles/meta-muse-custom-integrations), [CData](https://www.cdata.com/blog/connect-enterprise-data-meta-muse)).
- **A developer connector platform** (`muse.ai/platform`) for third-party submissions is reported ([cryptobriefing](https://cryptobriefing.com/meta-muse-developer-connector-api-access/), [TechCrunch, 2026-09-23](https://techcrunch.com/2026/09/23/everything-new-coming-to-metas-ai-agent-muse/)). Sources disagree on how open it is.
- **Muse Code** reportedly supports MCP servers directly.
- A Zapier connector for Muse is reported ([Zapier](https://zapier.com/blog/zapier-connector-in-muse/)).
- Meta reportedly **does not review custom connectors**, so trust sits with the connector owner. That's us.

### 4.3 What this means
- The spec's rule still holds: **we never call Muse. There is no Muse API to call.**
- The plausible future direction is the reverse. **Muse calls *our* API** as a custom connector, using a scoped API client credential. That fits the spec's optional `MuseBridge` without inventing anything, because Muse would be a client of our documented API.
- Not doing it now (per instructions). To prepare at no extra cost:
  - Design the API auth so a third client type (`operator-agent`) can be added with read-mostly scopes.
  - Make the high-impact endpoints (enable direct mode, change budget, change account) refuse that client type entirely, so owner authorization (PRD §13) can't be bypassed through the agent.
- Security note: any connector gives an LLM agent our API credential. Product descriptions are untrusted input (ARCH §6), and Muse will read them. Prompt-injection exposure is real, which is one more reason to keep the agent client read-mostly.

### 4.4 Verification to do later (owner, in their Muse account)
1. Is custom-connector creation visible in the owner's account and region?
2. Supported transports and auth: REST with API key? MCP? OAuth?
3. Can a connector be restricted to read-only?
4. Where are credentials stored, and can they be revoked?
5. Record the results in `docs/verification-record.md`.

---

## 5. Content generation & media providers

| Item | Status | Handling |
|---|---|---|
| Text LLM | **Not specified** in spec (gap A-2) | Add `ContentGenerationProvider`. Mock produces deterministic, clearly-labelled template text. Choosing a real provider is a paid-service decision, so ask the owner. |
| Image/voice/video generation | Interface specified. No provider chosen. | Mock only. Each asset records provider, model, prompt hash, content hash and rights. |
| Generated depiction of real products | Policy risk | PRD forbids deceptive demonstrations. Compliance flags AI-generated product imagery as `review` by default. |
| Voice cloning / real-person likeness | Not addressed in spec | Disallowed until the owner sets an explicit policy. |

---

## 6. Capability matrix at stage 1 (what the system will report)

| Capability | ID | US | Source of truth |
|---|---|---|---|
| `affiliate.product_search` | `unknown` | `unknown` | Mock: `available` (flagged `mock`) |
| `affiliate.commission_terms` | `unknown` | `unknown` | — |
| `affiliate.create_link` | `unknown` | `unknown` | — |
| `affiliate.orders` | `unknown` | `unknown` | — |
| `publish.draft_upload` (`video.upload`) | `requires_approval` | `requires_approval` | V-Official: exists, needs approval |
| `publish.direct` (`video.publish`) | `requires_approval` | `requires_approval` | Audit also required |
| `publish.product_association` | `not_supported` | `not_supported` | No evidence of API support |
| `analytics.video_metrics` | `unknown` | `unknown` | — |
| `manual_import.products` | `available` | `available` | Ours |
| `manual_import.analytics` | `available` | `available` | Ours |
| `muse.connector` | `unknown` | `unknown` | V-Secondary only |

Mock providers must report themselves as `provider = "mock"` so a mock capability can never be confused with a real one in reports or gates. The publication gate must reject `provider = "mock"` in any environment where `NODE_ENV=production`.

---

## 7. Owner verification checklist (later — not required now)

Extends `ASSUMPTIONS-AND-BOUNDARIES.md` §"Phase 0 verification checklist". Do these only when you choose to move past mocks.

**US**
1. Creator eligibility in TikTok Shop US.
2. TikTok for Developers app registration. Content Posting API product approval: `video.upload` first.
3. Partner Center: app category that grants creator affiliate scopes. Exact scope names.
4. One authorized test creator account (private) for the draft-upload test.

**ID**
5. Whether creator affiliate APIs exist for ID under TikTok Shop by Tokopedia, and which portal issues them.
6. Content Posting API availability for ID accounts.
7. Disclosure obligations for affiliate content in Indonesia (A-8).

**Muse**
8. Items in §4.4.

Record each answer in `docs/verification-record.md` with a date and evidence.
