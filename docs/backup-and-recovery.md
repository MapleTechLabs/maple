# Backup and recovery

What Maple backs up, how, and how recovery is proven. This is the operator guide behind the
"backups and tested restoration" control (SOC 2 A1.2/A1.3, ISO 27001 A.8.13/A.8.14). It lists
each system, its recovery mechanism, and the evidence it produces.

## Inventory

| System                                          | What it holds                                                                                                               | Backup / recovery mechanism                                                                                                                                                                                                                                                                                                                                                    | Evidence                                                                      |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| **PlanetScale Postgres** (`main` branch)        | System of record: org configuration, ingest and API keys, dashboards, alert rules and incidents, error issues, integrations | Vendor-managed scheduled backups (every 12 h, retained 2 days by default policy) plus point-in-time recovery inside the retention window. Multi-replica cluster.                                                                                                                                                                                                               | Restore drill below; `pscale backup list maple main`                          |
| **Tinybird / ClickHouse** (telemetry warehouse) | Traces, logs, metrics, product events                                                                                       | Replicated, vendor-managed ClickHouse (Tinybird SOC 2 report covers durability). Rows are accepted by the ingest gateway only after a WAL commit; sealed WAL segments are shipped to S3 until exported, so a gateway task dying does not lose accepted data ([`ingest-wal-durability.md`](ingest-wal-durability.md)). Raw tables carry the retention TTLs in `datasources.ts`. | Vendor report; WAL S3 bucket lifecycle config in `apps/ingest/alchemy.run.ts` |
| **Cloudflare R2** (`replay-blobs`)              | Session-replay payloads                                                                                                     | Cloudflare-managed durability; regenerable from customers' SDKs, not a system of record                                                                                                                                                                                                                                                                                        | Vendor report                                                                 |
| **Cloudflare R2** (`migration-uploads`)         | History sent from another tool, until it is imported                                                                        | Cloudflare-managed durability; the agent can send it again, not a system of record                                                                                                                                                                                                                                                                                             | Vendor report                                                                 |
| **GitHub**                                      | Source, migrations, infrastructure definitions                                                                              | Every clone is a full copy; GitHub's own durability                                                                                                                                                                                                                                                                                                                            | Vendor report                                                                 |
| **Clerk**                                       | Users, organisations, memberships                                                                                           | Vendor-managed; exportable through the Clerk API                                                                                                                                                                                                                                                                                                                               | Vendor report                                                                 |
| **Infisical**                                   | Secrets                                                                                                                     | Vendor-managed                                                                                                                                                                                                                                                                                                                                                                 | Vendor report                                                                 |

The application database is the only system that is neither vendor-durable by contract nor
regenerable, so it is the one with a first-party restore drill.

## The restore drill

`packages/db/scripts/restore-test.ts` restores the newest successful backup of `main` into a
throwaway branch, proves the data is usable, writes a report, and deletes the branch:

```bash
PLANETSCALE_ORG=<org> bun run backup:restore-test
```

It records, in order:

1. **Backup configuration as observed.** The source branch (cluster size, region, replica count)
   and the recent backups with state, size, completion and expiry. The actual cadence and
   retention are derived from these. This is the "backup settings" half of the evidence.
2. **The restore.**
   `pscale branch create <db> restore-test-<stamp> --restore <backup-id> --cluster-size PS_DEV --wait`.
   The source branch is only ever read (`branch show`, `backup list`). The restore lands in a new
   branch on its own cluster.
3. **Verification** on the restored branch, each a pass/fail row in the report:
    - the Drizzle migrations table (`drizzle.__drizzle_migrations`) is present;
    - every critical table exists (`org_ingest_keys`, `api_keys`, dashboards and their versions,
      alert rules/destinations/incidents, error issues and events, integrations), and the ones that
      are never empty in production hold rows;
    - the newest record falls inside the backup's own window: no later than the backup completed,
      no older than a day before it started. This distinguishes "the backup's snapshot" from
      "some data";
    - a parent/child join (`dashboard_versions → dashboards`) has no orphans;
    - one record reads back with its full history.

    A query that errors is a failed row, not a crash. The report is always written.

4. **Cleanup.** The only destructive call is `branch delete`. It passes through a gate
   (`assertThrowaway`) that refuses any name without the `restore-test-` prefix, the source
   branch, and `main`. The report is written before the delete is requested. A process `exit`
   hook re-requests the delete if anything exits early, because a leaked restore branch bills
   until someone notices. `RESTORE_TEST_KEEP_BRANCH=1` keeps it for inspection.

Locally the report lands in `packages/db/.restore-test/restore-test-report.{json,md}`
(gitignored; `RESTORE_TEST_REPORT_DIR` overrides it). In CI it goes to the job summary and the
`backup-restore-test-report` artifact. The repository is public, and so are its run logs and
artifacts. The report therefore carries no org slug and no record identifiers, and gives row
counts as orders of magnitude. A non-zero exit means a check failed. Treat a red scheduled run as
a recovery incident.

### Testing the drill

- **Locally, for real:** `PLANETSCALE_ORG=<org> bun run backup:restore-test` with a
  `pscale auth login` session. It takes 10 to 20 minutes, most of it PlanetScale provisioning the
  restored cluster. The PS_DEV branch is billed for that window. Inspect
  `packages/db/.restore-test/`. This is the run that produces the first restore evidence.
- **Keep the branch:** add `RESTORE_TEST_KEEP_BRANCH=1` to poke at the restored data by hand, then
  `pscale branch delete <db> restore-test-<stamp> --force`.
- **Failure path without a restore:** `RESTORE_TEST_SOURCE_BRANCH=does-not-exist` fails at
  `branch show`, before anything is created.
- **In CI:** the workflow runs only on its schedule or via
  `gh workflow run backup-restore-test.yml` after merge. A PR's CI does not run it. The first
  dispatch validates the OIDC trust. On the database it needs `read_branch`,
  `create_branch`, `delete_branch`, `connect_branch`, `delete_branch_password`, `read_backups`
  and `restore_production_branch_backup`. Beyond the restore access these are
  development-branch accesses; it never needs `delete_production_branch`. A trust missing
  `read_backups` fails at `backup list`. One missing the restore access fails at
  `branch create`. Both fail before anything is created. One missing the delete accesses
  restores fine and then leaves the branch behind, which the drill reports as a failed check.
  Only an organization administrator can change a trust's accesses.
- **Why the restore is `--cluster-size PS_DEV`:** a restore without an explicit size becomes a
  PS-10 branch flagged `production: true`, which only `delete_production_branch` can remove.
  PlanetScale cannot demote a Postgres restore branch afterwards. A PS_DEV restore is a
  development branch, so the CI token never needs an access that could reach `main`.

### Schedule

[`backup-restore-test.yml`](../.github/workflows/backup-restore-test.yml) runs the drill at 06:23
UTC on the first day of every quarter and on `workflow_dispatch`. No PlanetScale credential is
stored for it: `planetscale/auth-action` trades the job's GitHub OIDC token for a service token
that lives 45 minutes (the job timeout), and the step hands it to `pscale` as
`PLANETSCALE_SERVICE_TOKEN_ID` / `_TOKEN`. The org slug is `PLANETSCALE_ORG` from Infisical `dev`,
masked in the public run logs. The trust's ID is the `PLANETSCALE_OIDC_TRUST_ID` variable on the
`maintenance` GitHub environment, and the trust accepts only that environment of this repository:

```bash
pscale oidc-trust create --org <org> --name "github: backup restore drill" \
  --provider github_actions --max-ttl 2700 \
  --condition repository_id=1158615018 --condition repository_owner_id=282671153 \
  --condition environment=maintenance \
  --condition workflow_ref=MapleTechLabs/maple/.github/workflows/backup-restore-test.yml@refs/heads/main \
  --database-access maple:read_branch --database-access maple:create_branch \
  --database-access maple:delete_branch --database-access maple:connect_branch \
  --database-access maple:delete_branch_password --database-access maple:read_backups \
  --database-access maple:restore_production_branch_backup
```

The provider requires `repository_id` and `repository_owner_id`
(`gh api repos/MapleTechLabs/maple --jq '.id, .owner.id'`). `environment` alone would let any
`maintenance` job on `main` (the preview-orphan sweep too) mint this token, so `workflow_ref` pins
it to the drill's workflow.

Point-in-time recovery is the other restore path PlanetScale offers: any timestamp inside the
retention window, from the dashboard or `pscale branch create --from main --restore-point <iso>`
on current CLI releases. The drill restores a named backup because that is what proves the
_backups_ are recoverable. PITR uses the same base backups plus WAL, so the same evidence covers
it.

## Compliance-platform automations

The control asks for two things per period: backup configuration and proof of a successful
restore. Both are read-only API calls from the compliance platform, so they run on its schedule
without anyone uploading files.

**Backup configuration** (PlanetScale, needs a service token with `read_backups` on the database):

- `GET https://api.planetscale.com/v1/organizations/<org>/databases/maple/backup-policies`
- `GET https://api.planetscale.com/v1/organizations/<org>/databases/maple/branches/main/backups?state=success&per_page=10`
- Pass when a policy exists with retention ≥ 2 days and a `success` backup completed in the last
  24 hours. Evidence: the policies and the backup rows (id, size, completed_at, expires_at).

**Restore proof** (GitHub, `actions:read` on `MapleTechLabs/maple`):

- `GET /repos/MapleTechLabs/maple/actions/workflows/backup-restore-test.yml/runs?status=success&per_page=1`
- Download that run's `backup-restore-test-report` artifact and return
  `restore-test-report.json`.
- Pass when the run's `updated_at` is inside the last 365 days and the report's `status` is
  `pass`. Evidence: the report (backup restored, branch, every verification row) plus the run
  URL.

Storing the report in the compliance platform on each run gives it retention beyond GitHub's
90-day artifact cap.

For a dashboard screenshot as a supplement, the PlanetScale **Backups** page of `maple/main`
(schedule, retention, recent backups) is the one to capture.
