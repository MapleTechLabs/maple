import type { AlertDestinationId, AlertRuleId, OrgId } from "@maple/domain/http"
import { AlertingClusterWake, type AlertingClusterWakeApi } from "@maple/backend-platform/cluster-wake"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { CHAT_DIGEST_THRESHOLD } from "@maple/backend-notifications/delivery/chat-digest"
import {
	Array as Arr,
	Cause,
	Chunk,
	Context,
	Effect,
	Fiber,
	HashMap,
	Number as Num,
	Option,
	Ref,
	Scope,
} from "effect"

/** Destinations one lane wakes early per tick; the wake at the tick's end keeps its own cap. */
const DESTINATION_WAKES_PER_TICK = 50
/** Longest one rule's wakes may take; past it the end-of-tick wake delivers. */
const EARLY_WAKE_TIMEOUT = "2 seconds"
const EARLY_WAKE_CONCURRENCY = 4

/** Collects the destination of each notification the running rule queues, one entry per row. */
export const QueuedRuleDestinations = Context.Reference<
	Option.Option<Ref.Ref<Chunk.Chunk<AlertDestinationId>>>
>("@maple/backend/alerts/QueuedRuleDestinations", { defaultValue: () => Option.none() })

export const noteQueuedDestinations = (destinationIds: ReadonlyArray<AlertDestinationId>) =>
	Effect.flatMap(
		QueuedRuleDestinations,
		Option.match({
			onNone: () => Effect.void,
			onSome: (queued) => Ref.update(queued, Chunk.appendAll(Chunk.fromIterable(destinationIds))),
		}),
	)

type EarlyRows = HashMap.HashMap<AlertDestinationId, number>
type Admission = readonly [admitted: ReadonlyArray<AlertDestinationId>, early: EarlyRows]

/**
 * Which of a rule's destinations to wake now, given the rows already sent early this tick. A
 * destination past the chat digest threshold waits for the end of the tick, so alerts of many
 * rules still reach a channel as one digest rather than one message per rule.
 */
export const admitEarlyWakes = (early: EarlyRows, queued: ReadonlyArray<AlertDestinationId>): Admission =>
	Arr.reduce(Arr.dedupe(queued), [[], early], ([admitted, rows]: Admission, destinationId): Admission => {
		const sent = Option.getOrElse(HashMap.get(rows, destinationId), () => 0)
		const total = Num.sum(sent, Arr.filter(queued, (id) => id === destinationId).length)
		const allowed =
			sent === 0 ? HashMap.size(rows) < DESTINATION_WAKES_PER_TICK : total <= CHAT_DIGEST_THRESHOLD
		return allowed
			? [Arr.append(admitted, destinationId), HashMap.set(rows, destinationId, total)]
			: [admitted, rows]
	})

const wakeRuleDeliveries = Effect.fn("AlertsService.wakeRuleDeliveries")(function* (
	cluster: AlertingClusterWakeApi,
	orgId: OrgId,
	ruleId: AlertRuleId,
	destinationIds: ReadonlyArray<AlertDestinationId>,
) {
	yield* Effect.annotateCurrentSpan({
		orgId,
		"maple.alert.rule_id": ruleId,
		"maple.delivery.early_wakes": destinationIds.length,
	})
	yield* Effect.forEach(
		destinationIds,
		(destinationId) =>
			cluster.trigger({ _tag: "AlertDeliveryDestination", orgId, destinationId, ruleId }).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning(
								"Early alert delivery wake failed; a later tick end sends it",
							).pipe(
								Effect.annotateLogs({
									orgId,
									ruleId,
									destinationId,
									cause: summarizeCause(cause),
								}),
							),
				),
			),
		{ concurrency: EARLY_WAKE_CONCURRENCY, discard: true },
	).pipe(
		Effect.timeoutOrElse({
			duration: EARLY_WAKE_TIMEOUT,
			orElse: () =>
				Effect.logWarning("Early alert delivery wake timed out; a later tick end sends it").pipe(
					Effect.annotateLogs({ orgId, ruleId }),
				),
		}),
	)
})

/**
 * Wakes a rule's destinations as soon as the rule is done, instead of after every rule in the
 * tick. Best effort: whatever it holds back or fails to wake, the standard tick's end delivers.
 */
export const makeEarlyDeliveryWakes = Effect.gen(function* () {
	const cluster = yield* Effect.serviceOption(AlertingClusterWake)
	const early = yield* Ref.make<EarlyRows>(HashMap.empty())
	const fibers = yield* Ref.make(Chunk.empty<Fiber.Fiber<void>>())
	// Owned by the tick: a child of the rule's own fiber would be interrupted when the rule ends.
	const scope = yield* Scope.make()

	const evaluateThenWake = Effect.fnUntraced(function* <E, R>(
		wake: AlertingClusterWakeApi,
		rule: { readonly orgId: OrgId; readonly id: AlertRuleId },
		evaluate: Effect.Effect<void, E, R>,
	) {
		const queued = yield* Ref.make(Chunk.empty<AlertDestinationId>())
		yield* evaluate.pipe(Effect.provideService(QueuedRuleDestinations, Option.some(queued)))
		const queuedIds = yield* Ref.get(queued)
		const destinationIds = Chunk.toReadonlyArray(queuedIds)
		if (destinationIds.length === 0) return
		const admitted = yield* Ref.modify(early, (rows) => admitEarlyWakes(rows, destinationIds))
		if (admitted.length === 0) return
		const fiber = yield* wakeRuleDeliveries(wake, rule.orgId, rule.id, admitted).pipe(
			Effect.forkIn(scope, { startImmediately: true }),
		)
		yield* Ref.update(fibers, Chunk.append(fiber))
	})

	/** Runs one rule, then wakes what it queued once all its groups have committed. */
	const wakeAfterRule =
		(rule: { readonly orgId: OrgId; readonly id: AlertRuleId }) =>
		<E, R>(evaluate: Effect.Effect<void, E, R>) =>
			Option.match(cluster, {
				onNone: () => evaluate,
				onSome: (wake) => evaluateThenWake(wake, rule, evaluate),
			})

	/** Runs the rule loop, then waits for its wakes so none outlives the tick. */
	const settleAfter = <A, E, R>(ruleLoop: Effect.Effect<A, E, R>) =>
		ruleLoop.pipe(
			Effect.tap(() => Effect.flatMap(Ref.get(fibers), Fiber.awaitAll)),
			Effect.onExit((exit) => Scope.close(scope, exit)),
		)

	return { wakeAfterRule, settleAfter } as const
})
