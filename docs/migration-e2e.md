# Migration end to end

`scripts/migration-e2e.ts` moves an organization to Maple on a local stack: it starts a migration, runs
`run.mjs` the way a coding agent does, sends live telemetry, imports the history, compares the rows in
the warehouse with what the runner uploaded (the main fields of each, and of a log body the first 200
characters), compares a dashboard and an alert, and finishes. One service
goes live only after the history of the others is in. At the end it migrates the same tools a second
time, which must import nothing. Only the old tool can be a fake. Everything after it is the real API,
pollers, ingest gateway and warehouse.

## Stack

It needs `MAPLE_AUTH_MODE=self_hosted` with Postgres, Tinybird Local and the ingest gateway in
`INGEST_WRITE_MODE=tinybird`. The script changes rows in Postgres, so use a database of its own. The
environment file of the stack (`MAPLE_DEV_ENV_FILE`) is also the script's. Besides the keys of a
self-hosted Maple it holds:

| Variable                        | What the script does with it                 |
| ------------------------------- | -------------------------------------------- |
| `MAPLE_ROOT_PASSWORD`           | signs in as the person                       |
| `MAPLE_PG_URL`                  | reads the import's state, moves time forward |
| `TINYBIRD_HOST`                 | reads the stored rows                        |
| `TINYBIRD_TOKEN`                | same                                         |
| `MAPLE_INGEST_PUBLIC_URL`       | sends the live telemetry                     |
| `MAPLE_POLLERS_ALLOW_NONPROD=1` | lets the import run outside production       |

```bash
MAPLE_DEV_ENV_FILE=<stack env> bun dev api ai pollers    # the gateway runs next to it
bun --env-file=<stack env> scripts/migration-e2e.ts --fake
```

## Run

Between 00:00 and 01:00 UTC the runner waits: it sends a day one hour after it ended.

- `--fake` starts fakes of all the tools Maple has an adapter for. `--adapter posthog --fake` takes one.
- With a real account, name the tool and give its access:
  `SENTRY_AUTH_TOKEN=… SENTRY_ORG=<slug> bun --env-file=<stack env> scripts/migration-e2e.ts --adapter sentry`. It only
  reads from the tool. `--days` sets how much history to move (7).
- `--api` is the API's address when it is not `http://127.0.0.1:3472`.
- `--after-step '<command>'` runs a command at each `afterStep(…)` of the script, with its name in `E2E_STEP` and the
  temporary repository in `E2E_REPO`. Use it to take screenshots, or to stop the pollers at
  `half-imported`. The steps of the second migration begin with `again-`.

It ends with "Everything matched." and exits with 0, or with the list of what did not match and exits with 1. A migration that is
open when it starts is stopped. For a second run on the same UTC day, empty the `migration*` tables
first: the script sets the time a migration was created, so the one of the last run would count as newer.

Two things would take a day, so the script changes them in Postgres: the migration and its pull request
are older than the services' first data, and before the check the switch moves back by 24 hours, with a day less of history. For
a moment the late service has switched just now, to see the wait for the last day of history. The script also
makes Maple forget what the last run imported, or those days would be left out.
