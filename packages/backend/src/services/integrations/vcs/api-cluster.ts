/**
 * Effect Cluster Entities hosted on `apps/api`:
 *   - `PrReviewDebounceEntity` (`${orgId}:${repositoryId}:${prNumber}`): coalesces bursts of
 *     `synchronize` pushes across the 90-second debounce window before starting a review, and
 *     re-schedules failed deferred reviews cleanly.
 *   - `VcsBackfillEntity` (`${orgId}:${externalInstallationId}:${externalRepoId}`): serializes
 *     commit/branch backfills and rate-limited continuations per repository without coalescing
 *     distinct jobs into the same time slot.
 */
import type { ApiClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	Cause,
	Clock,
	DateTime,
	Effect,
	Layer,
	Number as Num,
	Option,
	PrimaryKey,
	Ref,
	Schedule,
	Schema,
	String as Str,
} from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

const MAX_DEFERRED_REVIEW_RETRIES = 5
const MAX_BACKFILL_ERROR_RETRIES = 10

const slotFor = (dueAtMs: number, windowMs: number): string =>
	String(Math.floor(Num.divideUnsafe(dueAtMs, Num.ReducerMax.combine(1_000, windowMs))))

/** Fast deterministic FNV-1a 32-bit hex digest so distinct backfill payloads never collide in a slot. */
const hashJobJson = (input: string): string => {
	let hash = 0x811c9dc5
	for (let i = 0; i < input.length; i = Num.increment(i)) {
		hash ^= Option.getOrElse(Str.charCodeAt(i)(input), () => 0)
		hash = Math.imul(hash, 0x01000193)
	}
	return Str.padStart(8, "0")((hash >>> 0).toString(16))
}

const enqueueRetryOptions = { schedule: Schedule.exponential("200 millis"), times: 2 }

const enqueueWithRetry = <E, R>(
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
				: Effect.logWarning(`[ApiCluster] Failed to enqueue ${label}`).pipe(
						Effect.annotateLogs({ ...attributes, cause: summarizeCause(cause) }),
						Effect.as(false),
					),
		),
	)

// ── 1. PR Review Push Debounce Entity ────────────────────────────────────────────────────────

export class PrReviewSchedulePushPayload extends Schema.Class<PrReviewSchedulePushPayload>(
	"PrReviewSchedulePushPayload",
)({
	orgId: Schema.String,
	repositoryId: Schema.String,
	prNumber: Schema.Int,
	headSha: Schema.String,
	dueAt: Schema.Int,
	jobJson: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `schedule:${this.headSha}:${this.dueAt}`
	}
}

export class PrReviewFlushPushPayload extends Schema.Class<PrReviewFlushPushPayload>(
	"PrReviewFlushPushPayload",
)({
	orgId: Schema.String,
	repositoryId: Schema.String,
	prNumber: Schema.Int,
	headSha: Schema.String,
	dueAt: Schema.Int,
	attempt: Schema.Int,
	jobJson: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `flush:${this.headSha}:${this.attempt}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export class PrReviewCancelDebouncePayload extends Schema.Class<PrReviewCancelDebouncePayload>(
	"PrReviewCancelDebouncePayload",
)({
	orgId: Schema.String,
	repositoryId: Schema.String,
	prNumber: Schema.Int,
}) {}

export const PrReviewDebounceEntity = Entity.make("PrReviewDebounce", [
	Rpc.make("SchedulePush", { payload: PrReviewSchedulePushPayload }).annotate(
		ClusterSchema.Persisted,
		true,
	),
	Rpc.make("FlushPush", { payload: PrReviewFlushPushPayload }).annotate(ClusterSchema.Persisted, true),
	Rpc.make("Cancel", { payload: PrReviewCancelDebouncePayload }).annotate(ClusterSchema.Persisted, true),
])

export const prReviewDebounceEntityId = (orgId: string, repositoryId: string, prNumber: number) =>
	`${orgId}:${repositoryId}:${prNumber}`

export const makePrReviewDebounceEntityLayer = (
	runDeferredReview: (jobJson: string) => Effect.Effect<{ readonly retryAfterMs: number | null }>,
) =>
	PrReviewDebounceEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* PrReviewDebounceEntity.client
			const latestHeadRef = yield* Ref.make<string | null>(null)
			return PrReviewDebounceEntity.of({
				SchedulePush: ({ payload }) =>
					Effect.gen(function* () {
						yield* Ref.set(latestHeadRef, payload.headSha)
						const client = makeClient(
							prReviewDebounceEntityId(payload.orgId, payload.repositoryId, payload.prNumber),
						)
						yield* enqueueWithRetry(
							"PrReviewDebounce.FlushPush",
							{
								orgId: payload.orgId,
								repositoryId: payload.repositoryId,
								prNumber: payload.prNumber,
								headSha: payload.headSha,
								dueAt: payload.dueAt,
							},
							client.FlushPush(
								new PrReviewFlushPushPayload({
									orgId: payload.orgId,
									repositoryId: payload.repositoryId,
									prNumber: payload.prNumber,
									headSha: payload.headSha,
									dueAt: payload.dueAt,
									attempt: 0,
									jobJson: payload.jobJson,
								}),
								{ discard: true },
							),
						)
					}),
				FlushPush: ({ payload }) =>
					Effect.gen(function* () {
						const latest = yield* Ref.get(latestHeadRef)
						// If another push arrived while this entity stayed warm, skip the superseded head.
						if (latest !== null && latest !== payload.headSha) return
						const { retryAfterMs } = yield* runDeferredReview(payload.jobJson)
						if (retryAfterMs !== null && payload.attempt < MAX_DEFERRED_REVIEW_RETRIES) {
							const now = yield* Clock.currentTimeMillis
							const dueAt = Num.sum(
								now,
								Num.ReducerMax.combine(15_000, Math.floor(retryAfterMs)),
							)
							const nextAttempt = Num.increment(payload.attempt)
							const client = makeClient(
								prReviewDebounceEntityId(
									payload.orgId,
									payload.repositoryId,
									payload.prNumber,
								),
							)
							yield* enqueueWithRetry(
								"PrReviewDebounce.FlushPush.retry",
								{
									orgId: payload.orgId,
									repositoryId: payload.repositoryId,
									prNumber: payload.prNumber,
									headSha: payload.headSha,
									attempt: nextAttempt,
									dueAt,
								},
								client.FlushPush(
									new PrReviewFlushPushPayload({
										orgId: payload.orgId,
										repositoryId: payload.repositoryId,
										prNumber: payload.prNumber,
										headSha: payload.headSha,
										dueAt,
										attempt: nextAttempt,
										jobJson: payload.jobJson,
									}),
									{ discard: true },
								),
							)
							return
						}
						yield* Ref.update(latestHeadRef, (current) =>
							current === payload.headSha ? null : current,
						)
					}),
				Cancel: () => Ref.set(latestHeadRef, "__cancelled__"),
			})
		}),
		{ concurrency: 1, maxIdleTime: "5 minutes", disableFatalDefects: true },
	)

// ── 2. VCS Backfill Entity ───────────────────────────────────────────────────────────────────

export class VcsBackfillRunPayload extends Schema.Class<VcsBackfillRunPayload>("VcsBackfillRunPayload")({
	orgId: Schema.String,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	branch: Schema.optional(Schema.String),
	dueAt: Schema.Int,
	slot: Schema.String,
	jobHash: Schema.String,
	errorAttempts: Schema.Int,
	jobJson: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `backfill:${this.branch ?? "default"}:${this.jobHash}:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export const VcsBackfillEntity = Entity.make("VcsBackfill", [
	Rpc.make("RunJob", { payload: VcsBackfillRunPayload }).annotate(ClusterSchema.Persisted, true),
])

export const vcsBackfillEntityId = (orgId: string, externalInstallationId: string, externalRepoId: string) =>
	`${orgId}:${externalInstallationId}:${externalRepoId}`

export interface VcsClusterJobResult {
	readonly retryAfterMs: number | null
	readonly retryReason?: "rate_limit" | "error"
}

export const makeVcsBackfillEntityLayer = (
	runBackfillJob: (jobJson: string) => Effect.Effect<VcsClusterJobResult>,
) =>
	VcsBackfillEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* VcsBackfillEntity.client
			return VcsBackfillEntity.of({
				RunJob: ({ payload }) =>
					runBackfillJob(payload.jobJson).pipe(
						Effect.flatMap(({ retryAfterMs, retryReason }) => {
							if (retryAfterMs === null) return Effect.void
							const isError = retryReason === "error"
							const nextErrorAttempts = isError
								? Num.increment(payload.errorAttempts)
								: payload.errorAttempts
							if (isError && nextErrorAttempts > MAX_BACKFILL_ERROR_RETRIES) {
								return Effect.logError(
									"[ApiCluster] Dropping VCS backfill job after max error retries",
								).pipe(
									Effect.annotateLogs({
										orgId: payload.orgId,
										externalRepoId: payload.externalRepoId,
										jobHash: payload.jobHash,
										errorAttempts: nextErrorAttempts,
									}),
								)
							}
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = Num.sum(
										now,
										Num.ReducerMax.combine(15_000, Math.floor(retryAfterMs)),
									)
									const client = makeClient(
										vcsBackfillEntityId(
											payload.orgId,
											payload.externalInstallationId,
											payload.externalRepoId,
										),
									)
									return enqueueWithRetry(
										"VcsBackfill.RunJob.retry",
										{
											orgId: payload.orgId,
											externalRepoId: payload.externalRepoId,
											jobHash: payload.jobHash,
											dueAt,
										},
										client.RunJob(
											new VcsBackfillRunPayload({
												orgId: payload.orgId,
												externalInstallationId: payload.externalInstallationId,
												externalRepoId: payload.externalRepoId,
												...Option.match(Option.fromUndefinedOr(payload.branch), {
													onNone: () => undefined,
													onSome: (branch) => ({ branch }),
												}),
												dueAt,
												slot: slotFor(dueAt, 10_000),
												jobHash: payload.jobHash,
												errorAttempts: nextErrorAttempts,
												jobJson: payload.jobJson,
											}),
											{ discard: true },
										),
									).pipe(Effect.asVoid)
								}),
							)
						}),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

export const API_CLUSTER_ENTITIES = [PrReviewDebounceEntity, VcsBackfillEntity] as const

export const makeApiClusterLayers = (handlers: {
	readonly runDeferredReview: (jobJson: string) => Effect.Effect<VcsClusterJobResult>
	readonly runBackfillJob: (jobJson: string) => Effect.Effect<VcsClusterJobResult>
}) =>
	Layer.mergeAll(
		makePrReviewDebounceEntityLayer(handlers.runDeferredReview),
		makeVcsBackfillEntityLayer(handlers.runBackfillJob),
	)

/**
 * Dispatches an `ApiClusterTrigger` directly to the local `Sharding` service on `apps/api`.
 * Returns `true` when durably enqueued, or `false` after logging so callers can fall back.
 */
export const dispatchApiClusterTrigger = (trigger: ApiClusterTrigger) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		switch (trigger._tag) {
			case "PrReviewPushDebounce": {
				const makeClient = yield* PrReviewDebounceEntity.client
				return yield* enqueueWithRetry(
					"PrReviewDebounce.SchedulePush",
					{
						orgId: trigger.orgId,
						repositoryId: trigger.repositoryId,
						prNumber: trigger.prNumber,
						headSha: trigger.headSha,
					},
					makeClient(
						prReviewDebounceEntityId(trigger.orgId, trigger.repositoryId, trigger.prNumber),
					).SchedulePush(
						new PrReviewSchedulePushPayload({
							orgId: trigger.orgId,
							repositoryId: trigger.repositoryId,
							prNumber: trigger.prNumber,
							headSha: trigger.headSha,
							dueAt: trigger.dueAt,
							jobJson: trigger.jobJson,
						}),
						{ discard: true },
					),
				)
			}
			case "PrReviewPushCancel": {
				const makeClient = yield* PrReviewDebounceEntity.client
				return yield* enqueueWithRetry(
					"PrReviewDebounce.Cancel",
					{
						orgId: trigger.orgId,
						repositoryId: trigger.repositoryId,
						prNumber: trigger.prNumber,
					},
					makeClient(
						prReviewDebounceEntityId(trigger.orgId, trigger.repositoryId, trigger.prNumber),
					).Cancel(
						new PrReviewCancelDebouncePayload({
							orgId: trigger.orgId,
							repositoryId: trigger.repositoryId,
							prNumber: trigger.prNumber,
						}),
						{ discard: true },
					),
				)
			}
			case "VcsBackfill": {
				const makeClient = yield* VcsBackfillEntity.client
				const dueAt = trigger.dueAt ?? now
				const jobHash = hashJobJson(trigger.jobJson)
				return yield* enqueueWithRetry(
					"VcsBackfill.RunJob",
					{
						orgId: trigger.orgId,
						externalRepoId: trigger.externalRepoId,
						jobHash,
						dueAt,
					},
					makeClient(
						vcsBackfillEntityId(
							trigger.orgId,
							trigger.externalInstallationId,
							trigger.externalRepoId,
						),
					).RunJob(
						new VcsBackfillRunPayload({
							orgId: trigger.orgId,
							externalInstallationId: trigger.externalInstallationId,
							externalRepoId: trigger.externalRepoId,
							...Option.match(Option.fromUndefinedOr(trigger.branch), {
								onNone: () => undefined,
								onSome: (branch) => ({ branch }),
							}),
							dueAt,
							slot: slotFor(dueAt, 10_000),
							jobHash,
							errorAttempts: 0,
							jobJson: trigger.jobJson,
						}),
						{ discard: true },
					),
				)
			}
		}
	})
