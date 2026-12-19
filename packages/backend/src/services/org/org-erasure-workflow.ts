/**
 * Effect Cluster Entity for draining a deleted organization's external data
 * (chat session DOs, R2 replay blobs, source maps, and ranked warehouse delete jobs).
 *
 * Keyed by `orgId` with `concurrency: 1` and persisted `DeliverAt` self-scheduling, so large
 * erasures (hundreds of R2 listing pages or long warehouse queues) drain with O(1) Durable Object
 * state, no step cap, and safe re-waking from hourly reconcile whenever rows remain.
 */
import { Cause, Clock, DateTime, Effect, Number as Num, PrimaryKey, Schema } from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { summarizeCause } from "@maple/backend/platform/describe-cause"

const SLOT_WINDOW_MS = 15_000

const slotFor = (dueAtMs: number): string => String(Math.floor(Num.divideUnsafe(dueAtMs, SLOT_WINDOW_MS)))

export class OrgErasureDrainPayload extends Schema.Class<OrgErasureDrainPayload>("OrgErasureDrainPayload")({
	orgId: Schema.String,
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `drain:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export const OrgErasureEntity = Entity.make("OrgErasure", [
	Rpc.make("Drain", { payload: OrgErasureDrainPayload }).annotate(ClusterSchema.Persisted, true),
])

export const makeOrgErasureEntityLayer = (
	runStep: (orgId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	OrgErasureEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* OrgErasureEntity.client
			return OrgErasureEntity.of({
				Drain: ({ payload }) =>
					runStep(payload.orgId).pipe(
						Effect.flatMap(({ nextAtMs }) => {
							if (nextAtMs === null) return Effect.void
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = Num.ReducerMax.combine(
										Num.sum(now, SLOT_WINDOW_MS),
										Math.floor(nextAtMs),
									)
									return makeClient(payload.orgId)
										.Drain(
											new OrgErasureDrainPayload({
												orgId: payload.orgId,
												dueAt,
												slot: slotFor(dueAt),
											}),
											{ discard: true },
										)
										.pipe(
											Effect.catchCause((cause) =>
												Cause.hasInterruptsOnly(cause)
													? Effect.interrupt
													: Effect.logWarning(
															"Failed to schedule next org erasure step",
														).pipe(
															Effect.annotateLogs({
																orgId: payload.orgId,
																dueAt,
																cause: summarizeCause(cause),
															}),
														),
											),
										)
								}),
							)
						}),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

/** Enqueues an immediate drain wake for `orgId`, coalescing duplicate wakes within the same 15s slot. */
export const dispatchOrgErasureTrigger = (orgId: string) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		const makeClient = yield* OrgErasureEntity.client
		yield* makeClient(orgId).Drain(
			new OrgErasureDrainPayload({
				orgId,
				dueAt: now,
				slot: slotFor(now),
			}),
			{ discard: true },
		)
	})
