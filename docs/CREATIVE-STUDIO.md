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

## The writer

The writer is the **Claude API** (`ANTHROPIC_API_KEY`). The model is `CREATIVE_MODEL` (default `claude-opus-5-5`) at `CREATIVE_EFFORT` (default `medium`).
- **Output:** the reply must match a JSON schema (structured outputs). The domain then trims lengths, assigns ids and drops claims that cite unknown evidence.
- **Refusals:** server-side fallbacks (`fallbacks: "default"`) are on, so a policy decline is retried on another model within the same call.
- **Product data:** sent inside `<product_data>` as JSON, with `<` escaped, and the instructions tell the model to treat it as data.
- **Where it runs:** only in the worker (`creative-generation` runs), one at a time per project.

**Budget.** Every call records its estimated cost in `operating_costs` (`content_generation`, metered, USD). A run is refused once the month's metered spend reaches `AI_MONTHLY_BUDGET_USD` (default 10). The check runs before each call, so one call can go slightly over the cap. Without a key, production has no writer: generation runs fail with "No creative writer is configured", and everything else, including prompts for a hand-written storyboard, still works.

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
