# Effect service architecture review

The three changes below are implemented. The graph now covers 6,900 source files, 455 Effect keys and 830 directed dependencies. Fourteen services meet the exploratory split thresholds, down from sixteen. The stricter audit still has zero findings.

The only changed edges are in onboarding. `OnboardingStepReads` now reads `AlertSetupReads`, which reads `Database`. This replaces its two direct dependencies on the full alert services. The other changes separate responsibilities inside existing services and keep their storage ownership intact.

## Reproduce the review

Run these from the repository root with dependencies installed. Each command scans the checkout directly. The dashboard and CLI use the same graph queries.

```bash
bun run audit:effect --graph split --limit 10 --json
bun run audit:effect --graph cross --from backend/org --to backend/alerts --json
bun run audit:effect --focus OnboardingStepReads --json
bun run audit:effect --focus AlertDestinationsService --json
bun run audit:effect --focus EnterpriseSsoService --json
bun run audit:effect --graph issues --json
bun run audit:effect --graph all --json > /tmp/maple-graph.json
```

Omit `--json` for text. In JSON, `totalMatches` counts callers before `--limit`, `matches` lists the ranked IDs, and `nodes` also includes their linked services. Node counts describe the whole scan. Each directed edge has all its read `sites`. Use `--search` for a name, key or path substring. Pass a qualified `file#name` ID to `--focus` for ambiguous names. Focus includes the links among neighbors, external reads of the selected key in `consumers`, and its attributed `writes`. The unfiltered `--json` report also includes writes outside recognized factories.

## Baseline

The scan at `2b69a0c2ae` covered 6,898 source files, 454 Effect keys and 830 directed dependencies. Sixteen services have at least eight dependencies or a factory of at least 900 lines. Use `--min-deps` and `--min-lines` with `--graph split` to change this review window. The existing audit found zero candidates across all rules, including its stricter split thresholds of ten dependencies or 1,000 lines.

Of 566 cross-domain links, 291 point to `backend/platform`. Check what a caller actually needs before changing the dependency. Domain names come from key declarations. For example, the query engine's `WarehouseExecutor` reads CLI `Mode` in [the CLI adapter](../apps/cli/src/core/warehouse.ts#L27). The query engine package itself does not need to import the CLI. The graph describes static construction and service reads. Use traces or query measurements for runtime cost.

## Implemented changes

### 1. Give onboarding a narrow alert setup read

[OnboardingStepReads](../packages/backend/src/services/org/OnboardingChecklistService.ts#L191) uses [AlertSetupReads](../packages/backend/src/services/alerts/AlertSetupReads.ts#L188) for two counts. Its direct dependencies fell from eight to seven. The reader shares the public lists' [rule visibility predicate](../packages/backend/src/services/alerts/AlertSetupReads.ts#L86) and [destination scope and validation](../packages/backend/src/services/alerts/AlertSetupReads.ts#L168). It only needs the database.

[Checklist tests](../packages/backend/src/services/org/OnboardingChecklistService.test.ts#L280) exercise reads and reward claims. Managed rules and other organizations' destinations do not count. Disabled destinations count. A failed read or malformed public configuration leaves the step incomplete. The claim reservation and billing paths are unchanged.

Keep the validated reads for now. A raw existence check would allow malformed rows to qualify. Measure rows returned and query count on the same fixtures before claiming any performance improvement.

### 2. Separate alert destination configuration from persistence

[Provider configuration](../packages/backend/src/services/alerts/AlertDestinationConfig.ts#L228) handles creation, updates, omitted and cleared values, and Linear team changes. [Provider tests](../packages/backend/src/services/alerts/AlertDestinationConfig.test.ts) exercise all ten types without constructing delivery or database layers.

[AlertDestinationsService](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L168) retains authorization, encryption, delivery and all five writes. The factory went from 772 to 446 lines. Its nine dependencies still merit review if a provider needs more infrastructure. The [transaction](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L390) updates the destination and clears stale Linear threads together. A [database test](../packages/backend/src/services/alerts/AlertsService.linear.test.ts) forces cleanup to fail, checks rollback, then verifies that a successful edit clears the automatic failure state.

### 3. Isolate SCIM directory lifecycle

[The SCIM helper](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.ts#L667) owns directory setup, token rotation, pause, resume and deletion. It follows the existing domain helper pattern. The parent service retains entitlement decisions, reconciliation and the [conditional directory claim](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.ts#L1388). Its factory went from 996 to 859 lines with the same six dependencies and nine writes.

[SSO tests](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.test.ts) cover concurrent setup, cleanup after lost or failed claims, connection replacement, rotation after plan expiry and a failed timestamp write after rotation. The public service and error types are unchanged.

## Leave these together for now

- [AlertEvaluation](../packages/backend/src/services/alerts/alert-evaluation.ts#L23) spans seven other domains in 87 lines. It wires specialized sources into the shared evaluator for preview and scheduled execution. Preserve that shared path. Revisit if a source starts taking on scheduling or delivery decisions.
- [CostSyncService](../packages/backend/src/services/cost/CostSyncService.ts#L200) wires a typed provider registry. Keep the exhaustive provider mapping and lease handling together. Revisit when adding a provider requires changing the sync algorithm.

## Verify each change

Use one independently revertible change per section. Compare the same focused graph and `--graph issues` before and after. Review any new reverse dependency, storage access, cycle or moved write against the actual source. A pair of domains depending on each other does not prove a service cycle.

```bash
bun run --cwd packages/backend test src/services/org/OnboardingChecklistService.test.ts src/services/alerts/AlertRulesService.test.ts src/services/alerts/AlertDestinationHydration.test.ts src/services/org/enterprise-sso/EnterpriseSsoService.test.ts
bun run --cwd packages/backend test src/services/alerts/AlertDestinationConfig.test.ts src/services/alerts/AlertsService.{linear,rules,delivery,google-chat,teams-incidentio}.test.ts
bun run --cwd apps/api test src/routes/v2/alerts.http.test.ts
bun run --cwd packages/domain test src/onboarding-checklist.test.ts
bun run --cwd packages/backend typecheck
bun test scripts/effect-audit.test.ts scripts/effect-audit.browser.test.ts
```

Keep the exploratory filters advisory. A service can remain a useful orchestration point even with many dependencies.
