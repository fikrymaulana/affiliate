# Creative Studio

The Creative Studio turns one catalog product into a short-form video plan and prompts for external AI video tools. It does not call any video-generation API: you paste the prompts into the tool, generate the clips there, and upload them back.

## Flow

1. **Product.** The project starts from a catalog product. The writer may state only the structured facts of the latest observation (price, rating and review count), each cited by its observation id. Facts you type in under "Your facts" guide the writer, but they are labelled `user:N`, and the compliance check rejects claims that rely on them.
2. **Direction.** Language, length (15, 30, 45 or 60 s), style (or "let the writer recommend"), tone, audience, objective, call to action and free instructions. TikTok and 9:16 are fixed for now; both are enums in the contract, so adding a platform or ratio is a contract change.
3. **Concepts.** The writer proposes three. You choose one.
4. **Storyboard.** A script and scenes with timings, camera, setting, lighting, composition, on-screen text, voice-over, sound, transition and the assets needed. Scene lengths are scaled to the chosen total, and each scene can be edited or rewritten on its own.
5. **Prompts.** Formatted from the storyboard by an adapter for each tool (`packages/domain/src/creative-prompts.ts`). This step makes no AI call and costs nothing.
6. **Files.** Product photos, references, logos and generated clips. They are stored in the private blob store and served only through the API and the dashboard's relay, never at a public URL. The file type is detected from the file's first bytes.
7. **Hand-off.** Creates a normal content package (`draft`) with the affiliate disclosure and an AI label. A person then runs compliance and approves it. After that, the storyboard can be rendered as text cards, or an uploaded generated clip can be used as the video (`POST /content/{id}/render` with `clipAssetId`). The clip is probed: it must be a playable, portrait video.

Every generated or edited concept set, storyboard and prompt set is stored as a numbered revision (`creative_revisions`). An edit must name the revision it started from, and a stale edit is refused (409 `REVISION_CONFLICT`). The project page can restore any earlier version as a new one.

## Growth videos

A **growth project** makes videos that sell nothing, to earn followers for a new account. It has no product. You start one from a market, an optional niche and an optional topic; with no topic, the writer proposes ideas for the niche.

- **What's the same:** the flow (ideas, then script and storyboard, single-scene rewrites, prompts, files and history), the AI keys and the budget.
- **What the writer must do** (`SYSTEM_GROWTH` in `packages/providers/src/creative/base.ts`):
  - No selling, links, prices or brand promotion.
  - Only well-established general facts, each cited as `general-knowledge` and shown under **Check before you film**.
  - Test results left as `[your result]` for you to fill in after filming.
  - No health, legal or financial advice.
  - An ending that earns the follow (a series, a question).
- **Defaults:** the educational style, and "filmed on a phone by one person, hands and voice only". Change them under Creative direction.
- **No hand-off:** a growth project never becomes a content package (409 `NOT_A_PRODUCT_PROJECT`). Film it and post it from TikTok yourself.

## The writer

The writer is chosen on the **AI keys** page (`/settings/ai`, owner only). You add entries, each a provider, key and model, and pick the active one. The worker reads the active entry at the start of every run, so a switch takes effect on the next run.

| Provider | API used | Structured output |
|---|---|---|
| Anthropic (Claude) | Messages API through `@anthropic-ai/sdk` | `output_config.format` (JSON schema), with server-side refusal fallbacks |
| OpenAI | Responses API, `POST /v1/responses` (plain fetch) | `text.format` with `type: json_schema`, `strict: true` |
| Google Gemini | `models/{model}:generateContent` (plain fetch) | `responseMimeType: application/json` with `responseJsonSchema` |
| OpenAI-compatible endpoint | `POST {baseUrl}/chat/completions` (plain fetch), for OpenRouter, Groq, DeepSeek, a self-hosted Ollama or vLLM, … | `response_format` `json_schema` (strict), or `json_object` with the schema written into the prompt for services without schema support |

How the writer works, whichever provider is active:
- **Same prompts everywhere.** Every provider gets the same instructions and the same rules (`packages/providers/src/creative/base.ts`).
- **Answers are checked.** Each answer is validated against the same schema, then normalized by the domain: lengths trimmed, ids assigned, claims citing unknown evidence dropped.
- **Product data stays data.** It is sent as JSON inside `<product_data>`, with `<` escaped.
- **Testing a key costs nothing.** The Test button does a free model lookup at the provider, not a generation.
- **Sources checked 2026-12-17:** OpenAI at developers.openai.com/api/docs; Gemini at aistudio.google.com/docs. The Gemini docs call `generateContent` the legacy API but keep it supported.

**OpenAI-compatible endpoints.** The entry carries a base URL (the part before `/chat/completions`) and a JSON mode.
- **Where the key goes:** it is sent only to that URL, and redirects are refused. Changing the URL requires typing the key again. A key can only be copied to an entry with the same URL.
- **Blocked addresses:** the app's own containers (`api`, `postgres`, `redis`, `n8n`, …), `localhost`/`127.x`, and link-local or metadata addresses. A model running on this server is reached by its LAN or tailnet address.
- **Test:** checks the model against `{baseUrl}/models` when the service lists models.
- **Output checks:** services vary in how well they follow a schema, so every answer goes through the same validation as the named providers. If runs fail with "did not match the expected shape", switch the entry to JSON mode or pick a stronger model.

**Keys.** A key is encrypted with `SECRETS_ENCRYPTION_KEY` in the secret store (`$DATA_DIR/secrets`, shared by the API and the worker). The database keeps only a reference and the last four characters, and the API never returns a key.
- **Reusing a key:** "Add another model with this key" copies the stored key into a new entry, so you can switch between Opus, Sonnet and Haiku by picking one.
- **Removing an entry** destroys its stored key.
- **With no entry active,** the writer falls back to `ANTHROPIC_API_KEY` (`CREATIVE_MODEL`, `CREATIVE_EFFORT`) if it is set. Otherwise generation runs fail with "No AI key is active".

**Budget.** Every call records its estimated cost in `operating_costs` (`content_generation`, metered, USD). A run is refused once the month's metered spend reaches `AI_MONTHLY_BUDGET_USD` (default 10).
- **Prices:** the app knows the list prices of the suggested Claude models. For any other model (all OpenAI and Gemini models), the entry must carry an input and output price per million tokens, or it can't be saved.
- **Thinking tokens:** billed as output, which matches how both OpenAI and Gemini bill them.
- **The cap can be overshot slightly:** it is checked before each call, so one call can go over.

## What the prompt adapters assume

Checked on 2026-12-17. Re-check when a tool changes, and update the adapter and this table together.

| Tool | What the adapter relies on | Source |
|---|---|---|
| Google Flow | Ingredients (your images, reused across clips for consistency), Scenebuilder (edit and extend shots, join clips), camera controls. No documented negative-prompt field, so things to avoid are stated in the prompt. No clip length is stated; scenes longer than 8 s are told to extend in Scenebuilder. | [Google: Meet Flow](https://blog.google/technology/ai/google-flow-veo-ai-filmmaking-tool/) |
| Veo 3.1 | Prompt elements: subject, action, style, camera, composition, focus, ambiance. Dialogue goes in quotes, and sounds are described. Clips are 4, 6 or 8 s; 9:16 is a setting; up to 3 reference images. The Gemini API preview was shut down on 2026-10-22. | [Veo docs](https://aistudio.google.com/docs/veo.md) |
| Gemini Omni Flash | Clips of 3 to 15 s; 9:16 is supported; native audio; up to 6 reference images; no negative-prompt parameter ("put your negatives in the regular prompt"). Extension adds 3 to 10 s, up to 30 s in total. Timecodes and "single continuous shot" help. | [Omni docs](https://aistudio.google.com/docs/omni.md) |

Every adapter writes one prompt per scene, plus a master prompt (look and continuity) and assembly notes. Each also tells the tool not to render text in the footage, not to change the product between shots, and not to show faces for the faceless style. Voice-over and on-screen text are added in editing, not generated.

## Not included

- **Video-generation APIs:** no tool is called directly. Add one only after verifying its official API, as a provider adapter.
- **AI image generation:** not built.
- **Joining several uploaded clips into one video:** not built. Join them in the tool (Scenebuilder) or an editor, then upload the finished clip.
