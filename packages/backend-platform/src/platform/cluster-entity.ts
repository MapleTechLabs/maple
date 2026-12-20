/**
 * Shared Effect Cluster primitives for self-scheduling Durable Object entities:
 *   - `nextDistinctWake` (guarantees self-scheduled follow-ups never collide with the running slot)
 *   - `enqueueWithRetry` (bounded exponential retry returning acceptance boolean)
 *   - `makeScheduledEntity` (typed, schema-validated entity + serialized `toLayer` + `dispatch` / `dispatchNow`)
 */
import { randomUUID } from "node:crypto"
import { Cause, Clock, DateTime, Effect, Number as Num, PrimaryKey, Schedule, Schema } from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { summarizeCause } from "./describe-cause"

export const slotFor = (dueAtMs: number, windowMs: number): string =>
	String(Math.floor(Num.divideUnsafe(dueAtMs, Num.ReducerMax.combine(1_000, windowMs))))

export const clampNextWake = (nowMs: number, candidateMs: number, minRescheduleMs: number): number =>
	Num.ReducerMax.combine(Num.sum(nowMs, minRescheduleMs), Math.floor(candidateMs))

/**
 * Computes the next wake epoch ms and dedup slot, bumping past `currentSlot` if the candidate
 * lands inside the currently executing request's bucket so Effect Cluster never drops the follow-up.
 */
export const nextDistinctWake = (
	nowMs: number,
	candidateMs: number,
	minRescheduleMs: number,
	windowMs: number,
	currentSlot?: string,
): { readonly dueAt: number; readonly slot: string } => {
	const safeWindow = Num.ReducerMax.combine(1_000, windowMs)
	const baseDueAt = clampNextWake(nowMs, candidateMs, minRescheduleMs)
	const baseSlot = slotFor(baseDueAt, safeWindow)
	if (currentSlot === undefined || baseSlot !== currentSlot) {
		return { dueAt: baseDueAt, slot: baseSlot }
	}
	const nextBucketStart = Num.multiply(
		Num.increment(Math.floor(Num.divideUnsafe(baseDueAt, safeWindow))),
		safeWindow,
	)
	const dueAt = Num.ReducerMax.combine(baseDueAt, nextBucketStart)
	return { dueAt, slot: slotFor(dueAt, safeWindow) }
}

const enqueueRetryOptions = { schedule: Schedule.exponential("200 millis"), times: 2 }

/** Retries a cluster RPC enqueue twice with exponential backoff, logging and returning `false` on failure. */
export const enqueueWithRetry = <E, R>(
	label: string,
	attributes: Record<string, string | number>,
	rpc: Effect.Effect<void, E, R>,
): Effect.Effect<boolean, never, R> =>
	rpc.pipe(
		Effect.retry(enqueueRetryOptions),
		Effect.as(true),
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logWarning(`[Cluster] Failed to enqueue ${label}`).pipe(
						Effect.annotateLogs({ ...attributes, cause: summarizeCause(cause) }),
						Effect.as(false),
					),
		),
	)

export class ClusterRescheduleError extends Schema.TaggedError<ClusterRescheduleError>()(
	"@maple/backend/ClusterRescheduleError",
	{
		entityId: Schema.String,
		dueAt: Schema.Int,
		message: Schema.String,
	},
) {}

export interface ScheduledEntityOptions<A> {
	readonly minRescheduleMs: number
	readonly defaultWindowMs: number
	readonly immediateWindowMs?: number
	readonly windowForData?: (data: A) => number
	readonly followUpData?: (data: A) => A
}

/**
 * Builds a serialized (`concurrency: 1`) self-scheduling Effect Cluster entity with schema-typed
 * persisted `Wake` (`DeliverAt`) and immediate `WakeNow` RPCs, deduplicated by bucketed `PrimaryKey`.
 */
export const makeScheduledEntity = <const Name extends string, A, I>(
	name: Name,
	dataSchema: Schema.Codec<A, I>,
	options: ScheduledEntityOptions<A>,
) => {
	class ScheduledWakePayload extends Schema.Class<ScheduledWakePayload>(`${name}WakePayload`)({
		data: dataSchema,
		dueAt: Schema.Int,
		slot: Schema.String,
	}) {
		[PrimaryKey.symbol]() {
			return `wake:${this.slot}`
		}
		[DeliverAt.symbol]() {
			return DateTime.makeUnsafe(this.dueAt)
		}
	}

	class ImmediateWakePayload extends Schema.Class<ImmediateWakePayload>(`${name}WakeNowPayload`)({
		data: dataSchema,
		slot: Schema.String,
	}) {
		[PrimaryKey.symbol]() {
			return `now:${this.slot}`
		}
	}

	const entity = Entity.make(name, [
		Rpc.make("Wake", { payload: ScheduledWakePayload, error: ClusterRescheduleError }).annotate(
			ClusterSchema.Persisted,
			true,
		),
		Rpc.make("WakeNow", { payload: ImmediateWakePayload, error: ClusterRescheduleError }).annotate(
			ClusterSchema.Persisted,
			true,
		),
	])

	const windowOf = (data: A) =>
		options.windowForData ? options.windowForData(data) : options.defaultWindowMs

	const toLayer = (
		run: (
			data: A,
			mode: "scheduled" | "immediate",
		) => Effect.Effect<{ readonly nextAtMs: number | null }>,
	) =>
		entity.toLayer(
			Effect.gen(function* () {
				const makeClient = yield* entity.client
				const scheduleNext = (
					entityId: string,
					data: A,
					nextAtMs: number | null,
					currentSlot?: string,
				) =>
					Effect.gen(function* () {
						if (nextAtMs === null) return
						const now = yield* Clock.currentTimeMillis
						const nextData = options.followUpData ? options.followUpData(data) : data
						const { dueAt, slot } = nextDistinctWake(
							now,
							nextAtMs,
							options.minRescheduleMs,
							windowOf(nextData),
							currentSlot,
						)
						const accepted = yield* enqueueWithRetry(
							`${name}.Wake`,
							{ entityId, dueAt },
							makeClient(entityId).Wake(
								new ScheduledWakePayload({ data: nextData, dueAt, slot }),
								{ discard: true },
							),
						)
						if (!accepted) {
							return yield* new ClusterRescheduleError({
								entityId,
								dueAt,
								message: `Failed to enqueue next ${name}.Wake after retries`,
							})
						}
					})
				const runGuarded = (entityId: string, data: A, mode: "scheduled" | "immediate") =>
					run(data, mode).pipe(
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logError(`[Cluster] ${name} handler defect; scheduling retry`).pipe(
										Effect.annotateLogs({
											entityId,
											mode,
											cause: summarizeCause(cause),
										}),
										Effect.andThen(
											Clock.currentTimeMillis.pipe(
												Effect.map((now) => ({
													nextAtMs: Num.sum(
														now,
														Num.ReducerMax.combine(
															60_000,
															options.minRescheduleMs,
														),
													),
												})),
											),
										),
									),
						),
					)
				return entity.of({
					Wake: ({ address, payload }) =>
						runGuarded(address.entityId, payload.data, "scheduled").pipe(
							Effect.flatMap(({ nextAtMs }) =>
								scheduleNext(address.entityId, payload.data, nextAtMs, payload.slot),
							),
						),
					WakeNow: ({ address, payload }) =>
						runGuarded(address.entityId, payload.data, "immediate").pipe(
							Effect.flatMap(({ nextAtMs }) =>
								scheduleNext(address.entityId, payload.data, nextAtMs),
							),
						),
				})
			}),
			{ concurrency: 1, disableFatalDefects: true },
		)

	const dispatch = (entityId: string, data: A, dueAtMs?: number) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const dueAt = Math.floor(dueAtMs ?? now)
			const makeClient = yield* entity.client
			return yield* enqueueWithRetry(
				`${name}.Wake`,
				{ entityId, dueAt },
				makeClient(entityId).Wake(
					new ScheduledWakePayload({
						data,
						dueAt,
						slot: slotFor(dueAt, windowOf(data)),
					}),
					{ discard: true },
				),
			)
		})

	const dispatchNow = (entityId: string, data: A) =>
		Effect.gen(function* () {
			const makeClient = yield* entity.client
			// Discrete immediate events (ack, resolve, manual check/prime) use a unique key so a
			// second event right after a completed WakeNow is never dropped by processed-key dedup.
			return yield* enqueueWithRetry(
				`${name}.WakeNow`,
				{ entityId },
				makeClient(entityId).WakeNow(
					new ImmediateWakePayload({
						data,
						slot: randomUUID(),
					}),
					{ discard: true },
				),
			)
		})

	return { entity, toLayer, dispatch, dispatchNow } as const
}
