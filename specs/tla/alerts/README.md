# Alert delivery specs (TLA+)

Two models of races in `packages/backend/src/services/alerts/AlertsService.ts`. Each
`*_Buggy*.cfg` names the vitest replay of its counterexample on its `Replay:` line
(`AlertsService.delivery-races.test.ts`).
Each has a passing config (the proposed fix), one or more `*_Buggy*.cfg` that must
fail (today's behaviour), and a `*_Vacuity.cfg` that must fail to show the pass is
not vacuous. The `Expect:` line at the top of each config says what TLC should report.

| Spec | Config | Expect |
| --- | --- | --- |
| AlertDeliveryLease | `AlertDeliveryLease.cfg` | pass |
| | `AlertDeliveryLease_Buggy.cfg` | `NoDoubleSend` violated (send outlasts the 30s lease) |
| | `AlertDeliveryLease_BuggyRequeue.cfg` | `NoDoubleSend` violated (finalize error requeues a landed send) |
| | `AlertDeliveryLease_Vacuity.cfg` | `SomeSendReachable` violated |
| AlertAllClear | `AlertAllClear_null.cfg`, `AlertAllClear_trigger.cfg` | pass (ideal: all-clear in the resolve transaction) |
| | `AlertAllClear_Shipped.cfg` | pass (shipped: decide after the commit, from delivery rows) |
| | `AlertAllClear_ShippedDuplicate.cfg` | `OneAllClear` violated (duplicate all-clear still possible) |
| | `AlertAllClear_BuggyStranded.cfg` | `NoStrandedPage` violated (flap-suppressed incident) |
| | `AlertAllClear_BuggyDuplicate.cfg` | `OneAllClear` violated (page lands between resolve and its all-clear) |
| | `AlertAllClear_Vacuity.cfg` | `PageCanLand` violated |

Run (needs `tla2tools.jar`, not yet pinned in `mise.toml` or CI):

```bash
java -cp tla2tools.jar tlc2.TLC -config AlertDeliveryLease_Buggy.cfg AlertDeliveryLease.tla
```

A passing run should report `distinct states > 1`.
