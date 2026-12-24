# @maple/clickhouse-cli

Apply Maple's ClickHouse schema (or check what's pending) against a vanilla
ClickHouse server. Standalone — no Maple API required.

## Quick start

The CLI is not on npm. Clone this repository, run `bun install`, then from its root:

```bash
# Apply every unapplied migration
bun packages/clickhouse-cli/src/cli.ts apply \
  --url=https://my-ch.example.com \
  --user=maple --password=$PASS \
  --database=default

# What's currently applied + what's pending
bun packages/clickhouse-cli/src/cli.ts status

# Print the DDL that would run, no execution
bun packages/clickhouse-cli/src/cli.ts dry-run | less
```

Connection flags can also come from env vars: `MAPLE_CH_URL`,
`MAPLE_CH_USER`, `MAPLE_CH_PASSWORD`, `MAPLE_CH_DATABASE` — handy in CI.

## What it does

On `apply`:

1. Connects + checks credentials (`SELECT version()`).
2. Creates `_maple_schema_migrations` if absent (the bookkeeping table).
3. For each migration not yet recorded, runs every `IF NOT EXISTS`
   statement in version order.
4. Records the migration in `_maple_schema_migrations`.

Re-runs are safe — already-applied migrations are skipped, and every
statement is idempotent.

The migrations themselves are bundled with the CLI (sourced from
`@maple/domain/clickhouse`'s `migrations` array — the same source the Maple
API uses). `version` prints the bundled count + Maple project revision so
you can confirm parity with a deployed Maple build.

## Exit codes

| Code | Meaning                                   |
| ---: | ----------------------------------------- |
|    0 | Success.                                  |
|    1 | Unexpected error (network, parse, etc).   |
|    2 | Bad usage / missing flags.                |
|    3 | ClickHouse rejected (bad creds, bad DDL). |
|    4 | ClickHouse upstream error (5xx).          |

## Permissions on the user

The user passed via `--user` needs DDL privileges (`CREATE TABLE`,
`CREATE MATERIALIZED VIEW`) AND read access to `system.tables` /
`system.columns` for status checks. After the schema is in place, the
collector / app user only needs `SELECT` + `INSERT` on the Maple tables.

Performance features are best-effort. The CLI records a feature only after all
of its DDL succeeds; an unsupported or failed optional index is reported in the
summary without rolling back correctness migrations. Search indexes apply to
newly written parts. Maple deliberately does not run cluster-wide
`MATERIALIZE INDEX` or `SELECT *` projection backfills automatically; existing
30-day telemetry ages into full coverage through TTL turnover.

## CI usage

```yaml
# .github/workflows/clickhouse-schema-drift.yml
- uses: actions/checkout@v6
  with:
      repository: MapleTechLabs/maple
- uses: oven-sh/setup-bun@v2
- run: bun install --frozen-lockfile
- name: Check pending migrations
  run: |
      bun packages/clickhouse-cli/src/cli.ts status \
        --url=${{ vars.MAPLE_CH_URL }} \
        --user=${{ vars.MAPLE_CH_USER }} \
        --password=${{ secrets.MAPLE_CH_PASSWORD }} \
        --database=${{ vars.MAPLE_CH_DATABASE }} \
        | tee status.txt
      grep -A1 "^pending:" status.txt | grep -q "(none)"
```
