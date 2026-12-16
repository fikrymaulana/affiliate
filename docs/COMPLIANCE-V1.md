# Content Compliance — Policies v1

Implements PRD §9. Every content package is checked against versioned policies per market before it can be published. A check is stored with the exact policy versions applied and, for rendered videos, the video's SHA-256, so an approval can never carry over to a different file.

## Results

- **pass:** nothing found. Content becomes `ready` only when a check that includes its rendered video passes.
- **review:** a person must decide. This blocks publication.
- **fail:** the package must be edited. This blocks publication.

Any `fail` makes the whole check fail; otherwise any `review` makes it review. **A missing or unreadable policy is a `review`, never a pass.** Every non-pass result raises an owner exception.

## Policies (migration 008)

| Policy | US | ID |
|---|---|---|
| `claims` | Health/medical, guaranteed outcomes, absolute ("100% safe"), scarcity/urgency → **fail**; superlatives, discounts → **review** | Same categories in Bahasa Indonesia |
| `claims.firstPerson` | "I tried / I use / my experience…" → **fail** (personal use is never fabricated) | "saya coba / aku pakai…" → **fail** |
| `disclosure` | Caption or on-screen text must include `#ad`, `#sponsored`, "affiliate link" or "commission" ([FTC Endorsement Guides](https://www.ftc.gov/business-guidance/resources/ftcs-endorsement-guides-what-people-are-asking)) | **Unresearched → every package is held for review** (INTEGRATION-GAPS A-8) |
| `overlay` | On-screen "link in bio", "shop now", URLs → **review** ([TikTok Content Sharing Guidelines](https://developers.tiktok.com/docs/en/content-sharing-guidelines)) | Indonesian equivalents → **review** |
| `products` | Ineligible/restricted product or policy-restricted niche → **fail**; elevated-risk niche → **review** | same |
| `media` | Asset rights must be owned, licensed or generated; synthetic voice or visuals require the package to be marked for an AI-generated label | same |

Further rules apply to every package:
- Each recorded claim must cite an observation of **this** product. Otherwise it fails. A package with no claim-to-evidence mapping is held for review.
- The content language must equal the market locale.

The engine reads all text that viewers see or hear: hook, script, caption, voice-over, CTA, hashtags, on-screen text, and every storyboard scene. The rendered cards show exactly the storyboard text, so the check covers what is in the video.

## Changing a policy

Insert a new row with a higher `version` and an `effective_from` date in a new migration. Never edit an existing version: past checks reference it. Researching Indonesian disclosure rules (A-8) means replacing the ID `disclosure` policy with a `researched` version and citing its source.

## Generated content

Generation uses only structured evidence: listed price, and rating with review count, each linked to its observation. Seller descriptions are untrusted text and are never turned into claims. Generated packages are drafts: a person approves them before rendering.
