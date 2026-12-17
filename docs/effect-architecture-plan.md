# Effect service architecture review

Start with the alert setup check in onboarding. It needs two facts and currently constructs two full alert services. This is a smaller, more testable change than splitting the services with the most dependencies.

## Reproduce the review

Run these from the repository root with dependencies installed. Each command scans the checkout directly. The dashboard and CLI use the same graph queries.

```bash
bun run audit:effect --graph split --limit 10 --json
bun run audit:effect --graph cross --from backend/org --to backend/alerts --json
bun run audit:effect --focus OnboardingStepReads --json
bun run audit:effect --graph issues --json
bun run audit:effect --graph all --json > /tmp/maple-graph.json
```

Omit `--json` for text. In JSON, `totalMatches` counts callers before `--limit`, `matches` lists the ranked IDs, and `nodes` also includes their linked services. Node counts describe the whole scan. Each directed edge has all its read `sites`. Use `--search` for a name, key or path substring. Pass a qualified `file#name` ID to `--focus` for ambiguous names. Focus includes the links among neighbors, external reads of the selected key in `consumers`, and its attributed `writes`. The unfiltered `--json` report also includes writes outside recognized factories.

## Baseline

The scan at `2b69a0c2ae` covered 6,898 source files, 454 Effect keys and 830 directed dependencies. Sixteen services have at least eight dependencies or a factory of at least 900 lines. Use `--min-deps` and `--min-lines` with `--graph split` to change this review window. The existing audit found zero candidates across all rules, including its stricter split thresholds of ten dependencies or 1,000 lines.

Of 566 cross-domain links, 291 point to `backend/platform`. Check what a caller actually needs before changing the dependency. Domain names come from key declarations. For example, the query engine's `WarehouseExecutor` reads CLI `Mode` in [the CLI adapter](../apps/cli/src/core/warehouse.ts#L27). The query engine package itself does not need to import the CLI. The graph describes static construction and service reads. Use traces or query measurements for runtime cost.

## Proposed changes in order

### 1. Give onboarding a narrow alert setup read

[OnboardingStepReads](../packages/backend/src/services/org/OnboardingChecklistService.ts#L193) loads rules with evaluation state and decodes every destination's public configuration. [The checklist](../packages/domain/src/onboarding-checklist.ts#L110) only tests whether each count is positive. Both org-to-alerts links come from this one check.

- First add characterization tests for managed-only rules, a missing destination, disabled destinations, two different orgs, failed reads and malformed stored configuration. Run both checklist reads and reward claims. Today a failed read leaves the step incomplete.
- Introduce one alerts-owned read interface for setup status. Share the [rule visibility predicate](../packages/backend/src/services/alerts/AlertRulesService.ts#L574) and [destination scope](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L527). Keep the existing reward contract. Start with the existing validation semantics and remove the two full layers from onboarding.
- Evaluate bounded existence queries separately. A raw row check could turn a decoding failure into a successful reward claim. Keep the validated path if parity fails. Measure rows returned and query count on the same fixtures before claiming a performance gain.

**Done when** `--focus OnboardingStepReads` shows one alerts dependency and neither full service, and the checklist and concurrent claim tests still pass. Keep the existing claim reservation and billing code unchanged.

### 2. Separate alert destination configuration from persistence

[AlertDestinationsService](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L426) has nine dependencies and a 772-line factory. The [update path](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L674) mixes channel-specific validation, merging previous secrets, encryption and database writes.

- Add table-driven cases for create and update, including omitted versus cleared values, unchanged destination type, invalid provider input, and Linear team changes.
- Extract the exhaustive provider configuration decisions into an alerts module with explicit inputs. Reuse the existing hydration and delivery code. Keep permission checks, encryption and persistence under the public service.
- Preserve the [single transaction](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L969) for the destination update and Linear thread cleanup. Test rollback and the reset of automatic failure state.

**Done when** each provider's configuration can be tested without constructing delivery or database layers, all five existing write sites have an accounted-for owner, and callers keep the same API. A smaller factory alone is insufficient evidence of improvement.

### 3. Isolate SCIM directory lifecycle after the alert changes

[EnterpriseSsoService](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.ts#L648) has six dependencies and a 996-line factory. Start with [directory creation, rotation, pause and deletion](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.ts#L1288). Keep connection reconciliation and entitlement checks explicit at the boundary. Leave domain verification and role mapping alone for this change.

**Done when** the existing SSO suite and focused directory tests cover concurrent setup, cleanup of an unclaimed directory, connection replacement, rotation after plan expiry and a failed timestamp write after rotation. Keep the public service and error types stable.

## Leave these together for now

- [AlertEvaluation](../packages/backend/src/services/alerts/alert-evaluation.ts#L23) spans seven other domains in 87 lines. It wires specialized sources into the shared evaluator for preview and scheduled execution. Preserve that shared path. Revisit if a source starts taking on scheduling or delivery decisions.
- [CostSyncService](../packages/backend/src/services/cost/CostSyncService.ts#L200) wires a typed provider registry. Keep the exhaustive provider mapping and lease handling together. Revisit when adding a provider requires changing the sync algorithm.

## Verify each change

Use one independently revertible change per section. Compare the same focused graph and `--graph issues` before and after. Review any new reverse dependency, storage access, cycle or moved write against the actual source. A pair of domains depending on each other does not prove a service cycle.

```bash
bun run --cwd packages/backend test src/services/org/OnboardingChecklistService.test.ts src/services/alerts/AlertRulesService.test.ts src/services/alerts/AlertDestinationHydration.test.ts src/services/org/enterprise-sso/EnterpriseSsoService.test.ts
bun run --cwd packages/domain test src/onboarding-checklist.test.ts
bun run --cwd packages/backend typecheck
bun test scripts/effect-audit.test.ts scripts/effect-audit.browser.test.ts
```

Add each new test file to its change's verification. Keep the exploratory filters advisory. After the first change lands, add a focused regression test that the checklist can run with only the alert setup reader supplied for alerts.
