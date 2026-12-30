# CLAUDE.md

Maple is an OpenTelemetry observability platform: an Effect UI (Vite) dashboard + Effect on the
backend, ClickHouse/Tinybird as the warehouse, PlanetScale Postgres for relational state.

## Workspace layout

- `apps/*`: deployables (web, api, ai, ingest, alerting, cli, landing, sandbox, ...).
- `packages/*`: shared code that knows Maple (`domain`, `query-engine`, `backend-*`, `ui`, `db`, ...).
  `views` is the Effect UI kit, charts and service map that `apps/web` and `apps/local-ui` share.
- `lib/*`: zero Maple knowledge, could ship as a standalone OSS library. New packages default to `packages/`.

`@maple-dev/effect-orm` lives in the separate effect-orm repo; change it there.

## Commands

```bash
bun run alchemy:build-deps     # before tests or typechecks inside one package, which read the SDKs' dist:
                               # in a fresh worktree and after SDK changes (cached, so rerun freely)
bun dev                        # full alchemy dev stack at https://[<worktree>.]<app>.localhost
bun dev api web                # subset
bun --filter=@maple/web dev   # single app, raw port
bun run test                   # each package's test script via turbo: Vitest, except apps/cli and
                               # packages/local-server, which use Bun's runner (vitest fails there)
bun run --cwd packages/domain test src/x.test.ts  # one package or file. Never `vitest --root` from the repo
                               # root: it caches another vitest copy, and later runs fail with "no tests" or
                               # "failed to find the current suite" until you delete node_modules/.vitest-cache
bun typecheck
bun run audit:effect --score --json        # architecture score, action signal and stopping rule
bun run audit:effect --graph split --json  # ranked services near split thresholds
bun run audit:effect --graph cross --from backend/alerts --to backend/org --json
bun run audit:effect --focus AlertEvaluation --json  # callers, dependencies, sites and writes
bun db:up && bun db:migrate:local
bun run --cwd packages/db db:generate   # new migration (effect-orm)
bun run dev:signin             # one-shot signed-in Clerk link (dev user david+clerk_test@gmail.com)
```

Dev password fallback: `Maple-Dev-Kx92qZ!`.

For architecture reviews, run the graph commands at the repo root. Use `--graph issues` for audit
findings, `--graph all` for the whole graph, and `--limit` to cap ranked matches. Follow qualified
`file#name` IDs with `--focus`. Check the reported sites before proposing changes. A domain crossing
can be intentional. See `docs/effect-architecture-plan.md` for the review sequence.

## Style

- A code comment is one to three lines, headers and JSDoc included. Longer reasoning goes in the PR.

## After a task

When you finish a task, file each thing that slowed you down (flaky test, broken script, stale doc) or
that you had to work around (an awkward or missing API, poor developer experience) as its own GitHub
issue labelled `agent-complaint`; none if nothing did. Say what happened, how to reproduce it, what it
cost and any workaround you used. Don't fix it now; a nightly run opens PRs for the safe ones and never
merges.

- Comment on an open complaint instead of filing a duplicate. Subagents report to their parent; the
  nightly run files none.
- The repo is public: no secrets, customer names or internal URLs. Report security holes to the user, never
  in an issue.

## Guardrails

Checks cannot catch these; they guard production and credentials.

- Migrations apply in the prd alchemy deploy. `db:migrate` is for local databases; never point it at prd.
- Deployment secrets are classes in `packages/infra/src/secrets.ts` (who may bind each, which
  Infisical environments hold it). After changing one, run `bun run secrets:drift` (needs Infisical; CI
  cannot).
- Never type or print `PREVIEW_SIGNIN_KEY`; sign in to a PR preview with
  `infisical run --env dev -- bun run preview:signin <n>` (`docs/pr-previews.md`).
- Repository sandbox (`apps/ai/src/mcp/tools/sandbox.ts`): refs are validated (`unsafeRef`) before the
  GitHub call, the clone credential never appears in command arguments, and commands run
  unprivileged, read-only and without egress. Verify with `bun run --cwd apps/sandbox verify:image`.
