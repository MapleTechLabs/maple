# Alert delivery specs (TLA+)

Two models of races in `packages/backend/src/services/alerts/AlertsService.ts`. Each spec has
configs for the shipped code, for earlier code (`*_Buggy*`, which must fail), and a
`*_Vacuity.cfg` that must fail to show the pass is not vacuous. Each `*_Buggy*.cfg` names the
vitest replay of its counterexample on its `Replay:` line (`AlertsService.delivery-races.test.ts`).

The first line of every config is its verdict, `\* Expect: pass` or `\* Expect: violated <Invariant>`.
`bun run tla:check` model-checks every config under `specs/tla` and fails on any other verdict;
CI runs it in the TypeScript quality shard.

| Spec               | Config                                                | Expect                                                                                           |
| ------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| AlertDeliveryLease | `AlertDeliveryLease.cfg`                              | pass (shipped: renewal every TTL/3, sends stopped when the confirmed lease runs low)             |
|                    | `AlertDeliveryLease_StalledFinalize.cfg`              | `NoDoubleSend` violated (open: success write held up past the lease; needs provider idempotency) |
|                    | `AlertDeliveryLease_LongLease.cfg`                    | pass (alternative: a fixed lease longer than any send)                                           |
|                    | `AlertDeliveryLease_BuggyRenewalLapse.cfg`            | `NoDoubleSend` violated (renewal without the send guard)                                         |
|                    | `AlertDeliveryLease_Buggy.cfg`                        | `NoDoubleSend` violated (send outlasts the 30s lease)                                            |
|                    | `AlertDeliveryLease_BuggyRequeue.cfg`                 | `NoDoubleSend` violated (finalize error requeues a landed send)                                  |
|                    | `AlertDeliveryLease_Vacuity.cfg`                      | `SomeSendReachable` violated                                                                     |
| AlertAllClear      | `AlertAllClear_null.cfg`, `AlertAllClear_trigger.cfg` | pass (ideal: all-clear in the resolve transaction)                                               |
|                    | `AlertAllClear_Shipped.cfg`                           | pass (shipped: decide after the commit, from delivery rows)                                      |
|                    | `AlertAllClear_ShippedDuplicate.cfg`                  | `OneAllClear` violated (open: duplicate all-clear still possible)                                |
|                    | `AlertAllClear_BuggyStranded.cfg`                     | `NoStrandedPage` violated (flap-suppressed incident)                                             |
|                    | `AlertAllClear_BuggyDuplicate.cfg`                    | `OneAllClear` violated (page lands between resolve and its all-clear)                            |
|                    | `AlertAllClear_Vacuity.cfg`                           | `PageCanLand` violated                                                                           |
| AlertFlowRun       | `AlertFlowRun.cfg`                                    | pass (modeled v2 safety: fenced enqueue <= 1, no divergent replay, no open incident on cancelled) |
|                    | `AlertFlowRun_Unfenced.cfg`                           | `NoDoubleSend` violated (unfenced act read/write interleaves under lease lapse)                  |
|                    | `AlertFlowRun_Unjournaled.cfg`                        | `NoDivergentReplay` violated (v1 unjournaled gate flips to suppressed after notify paged)        |
|                    | `AlertFlowRun_Vacuity.cfg`                            | `NeverSent` violated                                                                             |
|                    | `AlertFlowRun_CleanupVacuity.cfg`                     | `NeverCleanedUp` violated (interrupted incident_open run reaches CleanupResolve -> CleanupCancel) |

The checker is [everystate](https://github.com/mattzcarey/everystate), pinned in the root
`package.json`: TLC's input and output formats, no Java. One config by hand, with the counterexample trace:

```bash
bunx everystate -config AlertDeliveryLease_StalledFinalize.cfg AlertDeliveryLease.tla
```

A spec that models code must change with it: when the code a spec mirrors changes, update the
spec in the same PR, or `tla:check` keeps passing on a design that is no longer shipped.
