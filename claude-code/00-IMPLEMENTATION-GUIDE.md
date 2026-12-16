# Claude Code Implementation Guide

Use this repository as the source of truth. Read README, PRD, architecture, assumptions and integration contracts before editing code.

## Global instructions
- Implement incrementally; do not scaffold the entire system in one pass.
- TypeScript strict mode and runtime validation at all external boundaries.
- Use migrations, not schema synchronization in production.
- Keep provider-specific code behind interfaces.
- Mock provider adapters until access is verified.
- Do not invent TikTok endpoints, fields, scopes or Muse APIs.
- Use idempotency for all write operations and publication.
- Write unit, integration and contract tests with each feature.
- Keep secrets out of source and logs.
- Add structured logging and correlation IDs.
- Document every assumption and update `docs/verification-record.md`.
- Ask before introducing paid services or changing core architecture.
- Run formatting, lint, typecheck and tests before declaring a phase complete.

## Completion report
At the end of each phase report:
1. files created/changed
2. commands run
3. tests and results
4. unresolved issues
5. assumptions requiring owner verification
6. exact next phase recommendation
