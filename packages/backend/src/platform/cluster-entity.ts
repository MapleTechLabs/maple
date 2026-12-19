/**
 * Shared Effect Cluster primitives for self-scheduling Durable Object entities:
 *   - `ScheduledWakePayload` / `ImmediateWakePayload` (persisted `DeliverAt` + bucketed `PrimaryKey`)
 *   - `nextDistinctWake` (guarantees self-scheduled follow-ups never collide with the running slot)
 *   - `enqueueWithRetry` (bounded exponential retry returning acceptance boolean)
 *   - `makeScheduledEntity` (entity + serialized `toLayer` + `dispatch` / `dispatchNow`)
 */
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

export class ScheduledWakePayload extends Schema.Class<ScheduledWakePayload>("ScheduledWakePayload")({
	args: Schema.Array(Schema.String),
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

export class ImmediateWakePayload extends Schema.Class<ImmediateWakePayload>("ImmediateWakePayload")({
	args: Schema.Array(Schema.String),
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `now:${this.slot}`
	}
}

export interface ScheduledEntityOptions {
	readonly minRescheduleMs: number
	readonly defaultWindowMs: number
	readonly immediateWindowMs?: number
	readonly windowForArgs?: (args: ReadonlyArray<string>) => number
	readonly followUpArgs?: (args: ReadonlyArray<string>) => ReadonlyArray<string>
}

/**
 * Builds a serialized (`concurrency: 1`) self-scheduling Effect Cluster entity with persisted
 * `Wake` (`DeliverAt`) and immediate `WakeNow` RPCs, deduplicated by bucketed `PrimaryKey`.
 */
export const makeScheduledEntity = <const Name extends string>(
	name: Name,
	options: ScheduledEntityOptions,
) => {
	const entity = Entity.make(name, [
		Rpc.make("Wake", { payload: ScheduledWakePayload }).annotate(ClusterSchema.Persisted, true),
		Rpc.make("WakeNow", { payload: ImmediateWakePayload }).annotate(ClusterSchema.Persisted, true),
	])

	const windowOf = (args: ReadonlyArray<string>) =>
		options.windowForArgs ? options.windowForArgs(args) : options.defaultWindowMs

	const toLayer = (
		run: (
			args: ReadonlyArray<string>,
			mode: "scheduled" | "immediate",
		) => Effect.Effect<{ readonly nextAtMs: number | null }>,
	) =>
		entity.toLayer(
			Effect.gen(function* () {
				const makeClient = yield* entity.client
				const scheduleNext = (
					entityId: string,
					args: ReadonlyArray<string>,
					nextAtMs: number | null,
					currentSlot?: string,
				) =>
					Effect.gen(function* () {
						if (nextAtMs === null) return
						const now = yield* Clock.currentTimeMillis
						const nextArgs = options.followUpArgs ? options.followUpArgs(args) : args
						const { dueAt, slot } = nextDistinctWake(
							now,
							nextAtMs,
							options.minRescheduleMs,
							windowOf(nextArgs),
							currentSlot,
						)
						yield* enqueueWithRetry(
							`${name}.Wake`,
							{ entityId, dueAt },
							makeClient(entityId).Wake(
								new ScheduledWakePayload({ args: [...nextArgs], dueAt, slot }),
								{ discard: true },
							),
						)
					})
				return entity.of({
					Wake: ({ address, payload }) =>
						run(payload.args, "scheduled").pipe(
							Effect.flatMap(({ nextAtMs }) =>
								scheduleNext(address.entityId, payload.args, nextAtMs, payload.slot),
							),
						),
					WakeNow: ({ address, payload }) =>
						run(payload.args, "immediate").pipe(
							Effect.flatMap(({ nextAtMs }) =>
								scheduleNext(address.entityId, payload.args, nextAtMs),
							),
						),
				})
			}),
			{ concurrency: 1, disableFatalDefects: true },
		)

	const dispatch = (entityId: string, args: ReadonlyArray<string>, dueAtMs?: number) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const dueAt = Math.floor(dueAtMs ?? now)
			const makeClient = yield* entity.client
			return yield* enqueueWithRetry(
				`${name}.Wake`,
				{ entityId, dueAt },
				makeClient(entityId).Wake(
					new ScheduledWakePayload({
						args: [...args],
						dueAt,
						slot: slotFor(dueAt, windowOf(args)),
					}),
					{ discard: true },
				),
			)
		})

	const dispatchNow = (entityId: string, args: ReadonlyArray<string>) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const makeClient = yield* entity.client
			return yield* enqueueWithRetry(
				`${name}.WakeNow`,
				{ entityId },
				makeClient(entityId).WakeNow(
					new ImmediateWakePayload({
						args: [...args],
						slot: slotFor(now, options.immediateWindowMs ?? options.defaultWindowMs),
					}),
					{ discard: true },
				),
			)
		})

	return { entity, toLayer, dispatch, dispatchNow } as const
}
