# Muse Playbook — Publishing Policy

Publishing modes:
- disabled: no publish or draft upload.
- draft: use official draft upload only if the scope and account authorization are verified.
- direct: use official direct publishing only if the app is approved, the user has authorized the required scope, the audit requirements are satisfied, creator-info/settings/consent steps are complete, and backend policy gates pass.

Before every action:
- verify account and market
- verify publication has not already been submitted
- verify product/link association where supported
- verify compliance pass
- verify disclosure and AI label requirements
- verify media constraints and verified hosting domain
- verify rate limits
- use idempotency key
- record provider publish ID and reconcile final status

A draft upload is not a published post. A published video is not necessarily a shoppable affiliate post. Never claim either without confirmation.

If any gate fails, stop and report the exact missing requirement. Never use unofficial browser tricks to evade the restriction.
