# CLAUDE.md

Maple is an OpenTelemetry observability platform: an Effect UI (Vite) dashboard + Effect on the
backend, ClickHouse/Tinybird as the warehouse, PlanetScale Postgres for relational state.

## Workspace layout

- `apps/*`: deployables (web, api, ai, ingest, alerting, cli, landing, sandbox, ...).
- `packages/*`: shared code that knows Maple (`domain`, `query-engine`, `backend`, `ui`, `db`, ...).
  `views` is the Effect UI kit, charts and service map that `apps/web` and `apps/local-ui` share.
- `lib/*`: zero Maple knowledge, could ship as a standalone OSS library. A `lib/` package that
  imports `@maple/domain` must move to `packages/`. New packages default to `packages/`.

`@maple-dev/effect-orm` lives in the separate effect-orm repo; change it there.

## Commands

```bash
bun dev                        # full alchemy dev stack at https://[<worktree>.]<app>.localhost
bun dev api web                # subset
bun --filter=@maple/web dev   # single app, raw port
bun run test                   # Vitest via turbo (NOT `bun test`)
bun typecheck
bun run tinybird:manifest      # after editing datasources.ts
bun run local-schema:bump <slug>   # local chDB schema bump for a datasources.ts change
bun db:up && bun db:migrate:local
bun run --cwd packages/db db:generate   # new migration (effect-orm)
bun run dev:signin             # one-shot signed-in Clerk link (dev user david+clerk_test@gmail.com)
```

Dev password fallback: `Maple-Dev-Kx92qZ!`. Toolchain is pinned in `mise.toml`; keep `bun` in sync
with `packageManager`.

## Guardrails

Checks cannot catch these; they guard production and credentials.

- Migrations apply in the prd alchemy deploy. `db:migrate` is for local databases; never point it at prd.
- Deployment secrets are classes in `packages/infra/src/secrets.ts` (who may bind each, which
  Infisical environments hold it). After changing one, run `bun run secrets:drift` and
  `bunx vitest run --config test/alchemy/vitest.config.mts secret-grants`.
- Never type or print `PREVIEW_SIGNIN_KEY`; sign in to a PR preview with
  `infisical run --env dev -- bun run preview:signin <n>` (`docs/pr-previews.md`).
- Repository sandbox (`apps/ai/src/mcp/tools/sandbox.ts`): refs are validated (`unsafeRef`) before the
  GitHub call, the clone credential never appears in command arguments, and commands run
  unprivileged, read-only and without egress. Verify with `bun run --cwd apps/sandbox verify:image`.

## Docs

Area docs live in `docs/` (index: `docs/README.md`). UI work starts at `apps/web/CLAUDE.md`.
Oracle tests (`@maple/oracle`, `*.oracle.test.ts`): read `packages/alerting-core/AGENTS.md` first.
