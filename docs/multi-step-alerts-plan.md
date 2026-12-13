# Multi-step alerts (alert flows): plan

Status: proposal, 2026-12-01. Mockup: see the PR or ask for `multi-step-alerts-mockup.html`.

## Why

Every tool, Maple included, models an alert as one query, one threshold, one list of people.
Today a Maple rule is: a signal (`AlertSignalType`), up to two severity tiers (`AlertThresholds`),
N-of-M breach counting, recovery hysteresis, and per-tier destinations or an escalation chain.
That is a good single check. It cannot express what an on-call engineer actually reasons through:

- "Error rate is up **and** p99 on the payment provider is up, within 10 minutes of each other."
- "Ignore it **unless** it is still bad 3 minutes later, and not while a deploy is rolling out."
- "Before paging anyone, pull the top failing endpoints and run an investigation."
- "If the investigation says it is the upstream provider, post to #payments and the status page;
  otherwise page the owning team's chain."
- "If it fires 3 times in a day, open a Linear issue even if each one resolved on its own."

People encode this today as several rules plus human glue. An alert flow encodes it once.

## The model

An **alert flow** is a trigger plus an ordered list of steps, read top to bottom like the
existing sentence editor. Branches nest; there are no cycles.

```
When      checkout error rate > 5% for 5m              (signal)
And       payments-api p99 > 1.2s within 10m of it     (correlate)
Unless    a deploy of checkout started in the last 15m (gate)
Wait      3m, then recheck the trigger still holds     (confirm)
Gather    top 5 failing routes, last 3 deploys         (enrich)
Investigate                                            (agent turn, waits for diagnosis, 5m cap)
Branch    on diagnosis.cause
  upstream provider -> Notify #payments, Update status page "Degraded"
  otherwise         -> Page "Checkout primary" chain at critical
After     unacknowledged 15m -> Page "Eng leads"
On resolve -> Post summary to the incident thread
```

### Step catalog

| Kind        | Steps                                                                                                                                   | Notes                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Trigger     | signal (any current `AlertSignalType`), error issue opened/regressed, anomaly, deploy event, inbound webhook                            | A flow can have several triggers combined with `all` / `any`.                                  |
| Correlate   | `and` / `or` over other signals, `then within <d>` (sequence), `compare to` (last week, baseline)                                       | Read the existing per-rule check state; no new query per flow.                                 |
| Gate        | `unless` (deploy in progress, maintenance, silence, outside hours), `only if` (env, service tier, group key matches)                    | Gates end the run as `suppressed`, recorded with the reason.                                   |
| Time        | `wait d then recheck`, `wait until acked or d`                                                                                          | Confirms or times out; max 24h per wait.                                                       |
| Enrich      | run a saved query or builder query, attach recent deploys, owner lookup, attach traces/logs sample                                      | Results land in the run context and in notification templates.                                 |
| Investigate | start one investigation (one agent turn ending in `submit_diagnosis`), wait up to `d`                                                   | Its diagnosis is typed output the next branch can read. Never split into planner/lanes.        |
| Branch      | `if <expr>` on severity, values, group labels, enrich results, diagnosis fields; `else`                                                 | Expressions from a small typed grammar, not free JS.                                           |
| Act         | notify destinations, page a chain, open incident, create Linear issue, post to chat, webhook, status page update, silence related rules | Every side effect is idempotent per (run, step path).                                          |
| Lifecycle   | `after unacked d`, `on resolve`, `if fired N times in d`                                                                                | Hang off the incident the flow opened. No `on reopen`: a breach that returns starts a new run. |

### What stays the same

- Signals keep today's evaluation exactly (`AlertsService.evaluateRule`, `alert_checks`,
  hysteresis, N-of-M). A flow trigger references a signal; it does not reimplement it.
- A plain rule is a flow with one trigger and one act step. We compile existing rules into that
  shape on read, so the rules list, v2 API and MCP tools keep working, and a user can "Add step"
  to any existing rule to upgrade it in place.
- Escalation chains, silences, maintenance windows and destinations are reused as-is; a chain is
  something a `Page` step points at.

## Engine

The escalation runner already does the hard part: a durable run, advanced by the alerting tick,
with compare-and-set on its position so each step is sent at most once
(`packages/alerting-core/src/escalation.ts`, `alert-escalation-runs.ts`). Flows generalise it.

- **Definition**: `AlertFlowGraph` (nodes and port edges) in `packages/domain/src/alert-flows.ts`.
  Limits: 40 nodes, 80 edges, waits <= 24h, no loops.
- **Versioning**: every save writes a new `version`. A run pins the version it started on, so an
  edit never changes a run mid-flight.
- **Run**: one per (flow, group key) while active. Row in `alert_flow_runs`: `status`
  (`running | incident_open | completed | suppressed | cancelled | failed`), `tokens_json`
  (one token per active path: the node it waits at, when it entered and when it wakes, plus the
  nodes already run), `next_wake_at` (the earliest token wake), `context` (trigger values,
  gathered counts, diagnosis), `incident_id`. Parallel paths are parallel tokens; the run ends when
  no token is left and its incident (if any) has resolved.
- **Resolution**: a run with no tokens and an open incident is `incident_open` and keeps a wake: the
  next `after unacked` due time, else a 5 minute poll. The rule tick also sets `next_wake_at = now`
  on the group's runs when the trigger's breach episode ends. When the claimed run sees its trigger
  no longer breaching, it resolves the incident in that fenced write. A resolved incident (by the
  trigger or by a person) starts a token on each `on resolve` node; once those finish the run is
  `completed` and frees its (flow, group key) slot. A run never reopens: a breach that returns
  after that starts a new run with its own incident, and one that returns while the old run still
  holds the slot starts its run when the old one ends. `if fired N times in d` is how a path reacts
  to a flapping signal.
- **Interpreter**: pure decisions per node in `@maple/alerting-core/flows` (`decideCorrelate`,
  `decideWait`, `decideInvestigate`, `decideBranch`, `firstHoldingGate`) and token moves
  (`takePort`, `sleepToken`). Each due token is decided on its own; the backend writes the run
  back fenced on `attempt`. All of it is unit-testable with no DB.
- **Scheduling**: the existing tick (`apps/alerting`) claims runs whose `wakeAt <= now`, the same
  lease as delivery. Correlation windows are answered from `alert_checks` and rule state, not new
  warehouse queries; enrich steps run through `WarehouseQueryService.compiledQuery()` with the
  `alert` profile and a per-run query budget.
- **Step log**: each step writes an `alert_flow_run_steps` row (step path, started/ended, outcome,
  output summary) and a `maple.alert_flow.step` span, so a run renders as a waterfall and is
  queryable like any trace.
- **Shadow mode**: a flow can run with every act step replaced by "would have sent". New flows
  default to shadow for their first day; the editor shows what it would have done.
- **Backtest**: replay the trigger and correlate steps over the last 7 days of `alert_checks`
  (no side effects, investigate/enrich skipped) and report how many incidents it would have
  opened versus the current rule.
- **Formal model**: extend `packages/alerting-core/src/protocols/` with a run model (at-most-once acts under lease
  loss, waits and resolve racing) before the engine ships, as done for delivery leases.

## Data and API

- Postgres (`packages/db/src/tables/alert-flows.ts`): `alert_flows` (id, org, name, enabled,
  mode `live|shadow`, current version), `alert_flow_versions` (definition jsonb, createdBy),
  `alert_flow_runs`, `alert_flow_run_steps`. All org-scoped (add to `ORG_SCOPED_TABLES`).
- HTTP: `/api/alert-flows` CRUD, `/:id/backtest`, `/:id/runs`, `/runs/:runId`, `/runs/:runId/cancel`.
  `requires(alerts:write)` for writes, `alerts:read` for reads. v2: `alert_flows` resource.
- MCP: `alert_flows_list`, `alert_flow_run_get` (read), `alert_flow_upsert` (write, permission
  `alerts:write`), outputs in `packages/domain/src/mcp-outputs/`.
- Electric: sync `alert_flow_runs` for live run views (like incidents).

## UI

- **Rules and flows**: rules keep their list; flows get a sibling list under Alerts. A rule shows
  which flows route it.
- **Editor**: a node canvas (see Decisions). A "+" under each free output and on each edge opens
  a searchable step picker in the right-side inspector, and the picked step is wired in there;
  dragging from an output dot still connects two steps. Click a node to edit it in the inspector;
  with nothing selected the inspector lists the steps in order. Overlays for the last run and the
  7-day backtest. Shadow/live switch in the header. See
  `docs/research/alert-flow-builder-inspiration.md` for where this came from.
- **Run detail**: a waterfall of steps (reuses the trace waterfall), each with outcome and
  output, plus the context the branches read. Linked from the incident.
- **Templates** (not demo data): "Correlated outage", "Confirm before paging",
  "Investigate then route", "Repeat offender to Linear". Each opens prefilled with the user's own
  services.

## Phases

| Phase                           | Ships                                                                                             | Exit check                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 0 Spec                          | Domain schema, pure interpreter + tests, Oracle run model                                         | Interpreter covers every step kind and all scenarios pass     |
| 1 Runs behind rules             | Tables, migration, tick runs, existing rules run as 1-step flows in shadow alongside the old path | Shadow runs match real incidents 1:1 for a week in prd        |
| 2 Correlate + gate + wait       | Multi-trigger, `and/then/unless/only if`, wait-recheck, backtest API                              | Backtest on our own org shows fewer opens with no missed page |
| 3 Editor                        | Add-step editor, inspector, branches, run detail waterfall, shadow switch                         | Scene tests per step kind, screenshots on preview             |
| 4 Enrich + investigate + branch | Query/deploy enrich, investigate step, diagnosis-typed branches                                   | Investigation waits and times out cleanly; budget enforced    |
| 5 Act + lifecycle               | Linear, webhook, status page, silence acts, after-unacked, on-resolve, repeat-offender            | Idempotency tests under lease loss                            |
| 6 Surfaces                      | v2 API, MCP tools, CLI, templates, flip old path off                                              | Old evaluator path deleted                                    |

Behind a `alertFlows` rollout flag until phase 3 ships.

## Risks

- **Complexity creep into a programming language.** Hold the line: fixed step kinds, a typed
  expression grammar, no loops, no user code. Anything else is a webhook act.
- **Silent non-paging.** A gate or a failed step must never drop a page quietly: a failed
  investigate/enrich step continues with "unavailable" in context; any run that ends without an
  act after a confirmed trigger shows on the rule as "suppressed by <step>".
- **Latency to page.** Waits and investigation delay pages by design; the editor shows the worst
  case time-to-page for each path, and critical tiers can be set to page first and enrich after.
- **Cost.** Enrich and investigate run per run, not per check; cap runs per flow per hour and
  charge investigate against the org's AI credits like today.

## Decisions (2026-12-01)

1. **Canvas first.** The editor is a node canvas (signals, gates, waits, branches and actions as
   nodes, outputs wired by edges), not the vertical list. It is a DAG: fan-out runs paths in
   parallel, several edges may join one node, cycles are refused on save. The canvas has three
   overlays: Edit, Last run (taken path plus step timings) and Backtest 7d (counts on every edge).
   Built in the Foldkit kit on SVG edges, sharing pan/zoom ideas with `lib/grid-engine`; no React
   flow library. The stored definition is a node/edge graph with positions, so a read-only
   sentence summary can still be derived for the rules list, notifications and MCP.
2. **Rules stay; flows wrap them (proposed, revisit after phase 2).** A rule is the "what is bad"
   definition: query, threshold, hysteresis, `alert_checks` rows, all keyed on the rule id. A flow
   is "what happens next" and references rules as signal nodes. One rule can feed several flows.
   A rule no flow references gets an implicit one-node flow (notify its destinations), so today's
   behaviour is unchanged. Replacing rules would mean migrating checks, incidents, SLO/uptime
   ownership and the v2 API for no user-visible gain.
3. **Managed rules can start a flow, read-only.** SLO, uptime, cost-budget and audit rules appear
   as signal nodes that cannot be edited from the canvas. When a flow uses one, the flow owns
   notification for it, and the owning page says "routed by <flow>".

## Open questions

- Should a flow be allowed to cross teams (one flow paging two teams' chains), or should each
  flow belong to one team, as catalog ownership arrives?
- How many live runs per flow before we throttle (proposal: 50 concurrent, 200 per hour)?

## Build plan (2026-12-01)

### Simple alerts stay simple

- "New alert" keeps opening today's sentence-card rule editor. Most alerts never see a canvas.
- The rule editor gets one quiet way out: **Add steps** under the Notify card. It creates a flow
  seeded with this rule as its `When` node and its destinations as a `Notify` node, then opens
  the canvas. Nothing else in the simple editor changes.
- A rule a flow routes shows "Routed by <flow>" in place of its Notify card, with a link.
- "New flow" sits beside "New alert" on the rules page, plus flow templates.

### Agents build flows through a graph DSL, not pixels

- MCP tools: `list_alert_flows`, `get_alert_flow`, `validate_alert_flow`, `upsert_alert_flow`,
  `backtest_alert_flow`, `list_alert_flow_runs`, `get_alert_flow_run`.
- The agent sends nodes with ids and kind-specific params, and edges as `"gate.pass" -> "wait"`.
  No positions: the canvas lays out position-less nodes with ELK (as the service map does) and
  stores positions once a person moves something.
- Validation errors are typed and point at the node and port (unknown rule, cycle, unwired
  output, unreachable node, limits), with a `next` that names the fix, so an agent can loop
  validate -> fix -> backtest -> upsert without a person.
- An agent with `alerts:write` can save a flow live or in shadow (decided 2026-12-01); the
  tool description steers it to backtest first and the run log names the agent as author.
- Each flow round-trips to a one-paragraph sentence summary (`render`), which is what the model
  reads back and what notifications and the rules list show.
- An existing rule can be upgraded by an agent (`upsert_alert_flow` with `from_rule_id`).

### Stack (gh stack, each PR reviewable alone)

| Branch                    | Ships                                                                                                                                 | Depends on                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `alert-flows/domain`      | Graph schema, validation, sentence summary, pure run interpreter, Oracle run model                                                    | main                                         |
| `alert-flows/storage-api` | Tables + migration, `AlertFlowsService` (versions), HTTP API, `alertFlows` rollout flag                                               | domain                                       |
| `alert-flows/engine`      | Run starter hooked into rule transitions, tick advancing runs, v1 node executors, shadow mode, spans                                  | storage-api                                  |
| `alert-flows/canvas`      | `/alerts/flows` list, canvas editor on the service map's xyflow canvas (+ handle connect), inspector, run detail, Add steps, lab page | domain (fixtures), storage-api for live data |
| `alert-flows/backtest`    | Replay over `alert_checks`, edge counts overlay                                                                                       | engine, canvas                               |
| `alert-flows/agents`      | MCP tools above, outputs in `mcp-outputs`, v2 resource                                                                                | storage-api, backtest                        |

`canvas` runs in parallel with `storage-api`/`engine` on fixtures. Everything is behind
`alertFlows` until the stack is in.

### Node set

The full catalog ships in the stack (decided 2026-12-01): Signal (any rule, managed ones
read-only), And/then-within, Unless, Wait-and-recheck, Gather, Investigate, Branch, Notify, Page,
Linear issue, Webhook, Status page, End, and the incident-event nodes (unacked, resolved,
repeats).

### Incidents belong to the flow (decided 2026-12-01)

A rule a flow routes keeps evaluating and recording checks but opens no incident and sends
nothing. The flow's first Notify/Page/Linear/Status node opens one incident for the run
(`alert_incidents.flow_id`, `flow_run_id`), titled after the flow, so a correlated outage is
one incident. Ack, resolve and escalation work on it as on any incident.

### Verification

- Domain/engine: vitest on the interpreter for every node kind and every race (ack vs wait,
  resolve vs investigate, lease loss mid-act); exhaustive exploration of the run model; PGlite service tests;
  `AlertsService` tests proving a routed rule opens no incident of its own.
- Canvas: scene tests per node kind and inspector; screenshots of empty, populated, selected,
  run overlay, backtest overlay, validation errors, mobile and light mode, from a lab page and
  the local stack.
- Agents: registry contract test; an end-to-end script that has an agent build the mockup's
  flow through the tools against the local API and asserts the stored graph.
- Preview: full `preview` label (alerts hub needs Electric), a separate agent builds and runs a
  flow, traces checked for the tick and executors.

## How the engine works (as built)

- **Routing.** A rule a live flow reads keeps its own evaluation, N-of-M and hysteresis, but
  opens no incident. Its breach episode is kept on `alert_rule_states.signal_since` and planned
  as a virtual open incident, so the existing lifecycle decides when an episode starts and ends.
  An episode start inserts one run per flow and group (`alert_flow_runs_active_group_idx`); its
  end wakes those runs. A disabled flow gives the rule its incidents back.
- **Shadow.** A shadow flow only watches: the rule opens and sends its own incidents as before,
  and each of its episodes also starts a shadow run that records what it would have sent.
- **Handover.** When a live flow reads a rule whose own incident is still open (a shadow flow
  switched to live, or a flow saved mid-breach), the next tick resolves that incident ("Handed to
  alert flow ...") and starts the flow's runs on the episode from the incident's start, so a wait
  that already elapsed does not wait again.
- **Timing.** A tick takes runs due within 15s and decides them at their wake, so a one minute
  wait wakes on the next tick. A run started by a rule tick is picked up by the next flow tick
  (the lanes run side by side), so a flow adds at most a minute before its first step.
- **Runner (v2 `effect/workflow`).** `AlertFlowRunner` rides the escalation lane each minute:
  claims due runs (`ORDER BY next_wake_at ASC, id ASC`) under a 60s lease (`attempt` CAS, renewed
  every 20s while running), and executes `AlertFlowWorkflow` (`effect/workflow`) over
  `PgWorkflowEngine`. Every node's decision and side effect is memoized in `alert_flow_activities`,
  durable timers and external signals (`TriggerEnded`, `IncidentAcknowledged`, `IncidentResolved`,
  `Workflow/InterruptSignal`, per-node investigation completions) live in `alert_flow_deferreds`,
  and multi-input non-correlate nodes use AND-join semantics across upstream branches. Legacy
  `engine_version = 1` rows drain on the previous token walker until finished.
- **Acts.** `AlertsService.flowAct` opens one incident per run (`flow_id`, `flow_run_id`, named
  after the flow), queues deliveries, starts the chain or opens a status page incident on the
  named component. It locks the run row on the claim's attempt and commits `alert_flow_runs`
  (`incident_id`, `acted`), `alert_flow_run_steps`, and `alert_flow_activities` in the same
  transaction, so a tick whose lease lapsed mid-act cannot page twice and a retry cannot diverge
  across gates (`packages/alerting-core/src/protocols/flow-run.oracle-model.ts`, fenced, unfenced, and unjournaled configs).
  Shadow mode records `would_send` and acts on nothing.
- **Resolve & cleanup.** The run's incident resolves when the triggering signal's episode ends,
  or via `Workflow.addFinalizer` / `flowResolveRun` whenever a run is cancelled, disabled, deleted,
  or hits `MAX_FAILURES`; the all-clear goes only to destinations the run told. `incident_event`
  nodes fire on unacknowledged (after N minutes), resolved, and repeated (N incidents from this
  flow in a window).
- **Investigate.** Each `investigate` node independently admits one investigation under the org's
  daily budget (producer `incident_triage`, freeform subject with the flow's context), kicks off
  its agent turn (routing immediately to `timeout` if the budget or agent is unavailable), and
  awaits diagnosis or timeout. `classify` asks the agent to lead its headline with one choice; the
  runner reads it back as `diagnosis.classification`.

### Known gaps (follow-ups)

- `classify` is read from the headline; a structured `classification` field on
  `submit_diagnosis` would be exact.
- Gather `error_traces` and `recent_logs` record nothing yet; `top_failing_routes` gathers the
  top error types, `recent_deploys` the releases.
- Correlation across different group keys (`match_groups_on` with differently grouped rules)
  can start one run per group; runs are not merged.
- The `alertFlows` flag gates creating flows only, so a flow can always be read, disabled or
  deleted; enabled flows keep running if it is turned off.
- A routed group that goes quiet ends its episode only once the liveness probe sees its
  telemetry flowing; unlike an incident's hold, an episode has no ceiling, so a group whose
  telemetry stays gone keeps its flow incident open until it reports again.
