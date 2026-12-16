# Operations Runbook

## Daily
- Review workflow failures and stale credentials.
- Check product evidence freshness.
- Check render queue and storage capacity.
- Check publication reconciliation.
- Check analytics ingestion lag.
- Review blocked content and policy changes.

## Weekly
- Review performance by market, niche, product and creative angle.
- Reconcile affiliate orders and settled commission.
- Review API scopes and account health.
- Review cost per generated asset and net contribution.
- Archive obsolete campaigns without deleting audit history.

## Incident: uncertain publication result
1. Do not immediately retry.
2. Query provider status using the publish ID.
3. Check account timeline if supported.
4. Reconcile the platform result with local state.
5. Retry only if the provider confirms the prior action did not publish.
6. Record incident and correlation ID.

## Incident: credential revoked
1. Disable provider capability for the affected account.
2. Pause dependent jobs.
3. Notify owner.
4. Reauthorize using official flow.
5. Run read-only health check before resuming.

## Incident: policy violation or account restriction
1. Stop publishing for the affected account/market.
2. Preserve request/response evidence with secrets redacted.
3. Do not attempt workarounds.
4. Notify owner and request platform clarification.
5. Resume only after eligibility/policy status is restored.

## Backup
- Daily PostgreSQL backup.
- Test restore periodically.
- Object storage versioning/lifecycle policy.
- Encrypt backups.
- Keep secrets separate from database backups.
