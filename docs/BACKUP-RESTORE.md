# Backup and restore

## What a backup contains

`pnpm backup` writes one directory, `BACKUP_DIR/<timestamp>/`, with mode 0700:

| File | Content |
|---|---|
| `app.dump.enc` | The application database: `pg_dump` custom format, no owner |
| `n8n.dump.enc` | The `n8n` database: workflows, executions and credentials. The credentials stay encrypted with `N8N_ENCRYPTION_KEY`. |
| `data.tar.enc` | `DATA_DIR`: import evidence and the encrypted provider-secret store |
| `manifest.json` | The format, time, each artifact's size and SHA-256, and the migration ledger. It holds no secrets. |

Every `.enc` file is AES-256-GCM under `BACKUP_ENCRYPTION_KEY`: `AABK1` | IV | ciphertext | tag. GCM authenticates the whole file, so a truncated or altered backup fails to restore; it never restores bad data silently.

**Without `BACKUP_ENCRYPTION_KEY`, a backup can't be restored.** Keep the key in a password manager off the host, together with `N8N_ENCRYPTION_KEY` and `SECRETS_ENCRYPTION_KEY`.

`pg_dump` and `pg_restore` run inside the Postgres container, so they match the server version. A newer client's dump can contain settings an older server rejects. Use `--local-tools` only where the local tools match the server (a managed database).

## Taking a backup

Run from the host in a repository checkout, with the production environment loaded:
```sh
pnpm backup                                             # DATA_DIR on the host
pnpm backup --data-container affiliate-api              # compose: DATA_DIR is the app_data volume mounted at /data
```
Schedule it daily (cron or a systemd timer) and before every upgrade. Copy each backup directory off the host (object storage or another machine), and keep at least 14 daily backups.

## Restoring

Restore never overwrites: it creates **new** databases and refuses names that already exist.
```sh
pnpm restore --from <backup dir> --database affiliate_autopilot_restored \
  [--n8n-database n8n_restored] [--data-dir /path/to/new/data]
```
1. Every artifact is checked against the manifest's SHA-256 before anything is created.
2. The application database is restored, then its migration ledger is compared with the manifest and the migration files.
3. Optionally, the n8n database and the data directory are restored.

Then switch over:
1. Stop the application: `podman compose --profile app stop api worker`.
2. Point `POSTGRES_DB` at the restored database. Or rename it in `psql`: `ALTER DATABASE affiliate_autopilot RENAME TO affiliate_autopilot_old; ALTER DATABASE affiliate_autopilot_restored RENAME TO affiliate_autopilot;`.
3. For a compose volume, load the restored files: `podman cp /path/to/new/data/. affiliate-api:/data/`.
4. Start the application and run the staging smoke test (`docs/RUNBOOK.md`).

## Restore drill

Repeat it every quarter, and after any change to the backup tooling. Record each drill here.

| Date | Source | Result |
|---|---|---|
| 2026-12-16 | Throwaway database with real traffic through the live API and worker: discovery for both markets, reports, exceptions, an owner CSV import | Backup: 4 encrypted artifacts, mode 0600. Restored into new databases and a new directory: all 19 non-empty tables had identical row counts (42 products, 42 observations, 40 scores, 37 capability rows, 11 audit entries, 10 idempotency records, …). The ledger was verified against the migration files; the evidence file was byte-identical. A backup with one byte altered was refused before any database was created. |
| 2026-12-16 | Data archived from inside a running container (`--data-container`) | Restored files identical to the source |
| 2026-12-16 | First production backup on `kenia`, taken by the systemd timer's service | Restored into `drill_app` and `drill_n8n`. The ledger was verified, all 33 tables had identical row counts, and the data directory was restored. Drill databases dropped afterwards. |

Unit tests cover the encryption: round trip, wrong key, an altered byte, truncation, an empty payload, and key validation (`packages/database/test/backup.test.ts`).
