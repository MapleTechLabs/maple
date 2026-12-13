# Alert protocol checks

Run `bun run --cwd packages/alerting-core test src/protocols` for the 29 scenarios.
They also run with the package tests and in the CI quality job. Each model covers one
bounded protocol. Update its actions and assumptions when the corresponding service changes.

| Model                                            | Shipped guarantee                                                                                                                                  | Important limits                                                                                                                                                                                                 |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [All-clear](all-clear.oracle-model.ts)           | A page that lands gets an all-clear once the worker and evaluator finish.                                                                          | One destination and one trigger. A late page between resolve and enqueue can still produce two all-clears. The transactional variant closes that gap.                                                            |
| [Delivery lease](delivery-lease.oracle-model.ts) | A provider shows one alert per delivery: the lease alone, or past it the send ledger, written right after the send, when the success write stalls. | A ledger write that itself outlasts the lease, or a worker that dies between the send and the ledger write, resends: only a provider key dedupes it. Writing the ledger before the send instead loses the alert. |
| [Flow run](flow-run.oracle-model.ts)             | At most one enqueue, no suppression after delivery, and no open incident once cancelled.                                                           | Two tick slots, six clock ticks, a two-tick lease and one gate flip. The cleanup witness uses one slot. This checks safety and reachability, without a time guarantee for cleanup.                               |

`alerts.oracle.test.ts` checks the state and transition counts for passing scenarios.
For a regression, open race or reachability witness it checks the exact violated invariant
and a shortest action sequence. For example, violating `NeverCleanedUp` demonstrates that
an interrupted run can wake, resolve its incident and finish cancellation. A model that
can no longer reach cleanup fails this test.

The implementation replays live in `packages/backend/src/services/alerts/`. See
`AlertsService.delivery-races.test.ts` for the long send, failed renewals, failed finalize
and flap suppression cases, and `AlertsService.flows.test.ts` for act fencing.

`AlertsService.delivery-conform.test.ts` replays delivery lease paths (`Shipped` walks and
the stalled-write traces) against two real workers with `Conform.check`. When the success write
stalls, an email destination gets one email because the second worker finds the send ledger
marker. When the ledger write stalls instead, email goes out twice while a webhook receiver that
dedupes on `idempotency-key` shows one alert, as the model predicts. A stopped send is retried
a minute later, while the model allows a reclaim at lease expiry. The all-clear model is not
replayed yet.
