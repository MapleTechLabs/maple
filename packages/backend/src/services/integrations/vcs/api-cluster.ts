/**
 * Effect Cluster Entities hosted on `apps/api`:
 *   - `PrReviewDebounceEntity` (`${orgId}:${repositoryId}:${prNumber}`): coalesces bursts of
 *     `synchronize` pushes across the 90-second debounce window before starting a review, and
 *     re-schedules failed deferred reviews cleanly.
 *   - `VcsBackfillEntity` (`${scope}:${externalInstallationId}:${externalRepoId}`): serializes
 *     commit/branch backfills and rate-limited continuations per repository without coalescing
 *     distinct jobs into the same time slot.
 */
import { GitCommitSha, VcsProviderId, VcsRepositoryId } from "@maple/domain/vcs"
import { OrgId } from "@maple/primitives"
import { ClusterRescheduleError, enqueueWithRetry, slotFor } from "@maple/backend/platform/cluster-entity"
import type { ApiClusterTrigger } from "@maple/backend/platform/cluster-wake"
import {
	Clock,
	DateTime,
	Effect,
	HashMap,
	Layer,
	Number as Num,
	Option,
	PrimaryKey,
	Ref,
	Schema,
	String as Str,
} from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

const MAX_DEFERRED_REVIEW_RETRIES = 5
const MAX_BACKFILL_ERROR_RETRIES = 10

/** Fast deterministic FNV-1a 32-bit hex digest so distinct backfill payloads never collide in a slot. */
const hashJobJson = (input: string): string => {
	let hash = 0x811c9dc5
	for (let i = 0; i < input.length; i = Num.increment(i)) {
		hash ^= Option.getOrElse(Str.charCodeAt(i)(input), () => 0)
		hash = Math.imul(hash, 0x01000193)
	}
	return Str.padStart(8, "0")((hash >>> 0).toString(16))
}

// ── 1. PR Review Push Debounce Entity ────────────────────────────────────────────────────────

export class PrReviewSchedulePushPayload extends Schema.Class<PrReviewSchedulePushPayload>(
	"PrReviewSchedulePushPayload",
)({
	orgId: OrgId,
	repositoryId: VcsRepositoryId,
	prNumber: Schema.Int,
	headSha: GitCommitSha,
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
	orgId: OrgId,
	repositoryId: VcsRepositoryId,
	prNumber: Schema.Int,
	headSha: GitCommitSha,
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
	orgId: OrgId,
	repositoryId: VcsRepositoryId,
	prNumber: Schema.Int,
}) {}

export const PrReviewDebounceEntity = Entity.make("PrReviewDebounce", [
	Rpc.make("SchedulePush", {
		payload: PrReviewSchedulePushPayload,
		error: ClusterRescheduleError,
	}).annotate(ClusterSchema.Persisted, true),
	Rpc.make("FlushPush", {
		payload: PrReviewFlushPushPayload,
		error: ClusterRescheduleError,
	}).annotate(ClusterSchema.Persisted, true),
	Rpc.make("Cancel", { payload: PrReviewCancelDebouncePayload }).annotate(ClusterSchema.Persisted, true),
])

export const prReviewDebounceEntityId = (orgId: OrgId, repositoryId: VcsRepositoryId, prNumber: number) =>
	`${orgId}:${repositoryId}:${prNumber}`

export const makePrReviewDebounceEntityLayer = (
	runDeferredReview: (
		orgId: OrgId,
		jobJson: string,
	) => Effect.Effect<{ readonly retryAfterMs: number | null }>,
	onDeferredReviewExhausted?: (input: {
		readonly orgId: OrgId
		readonly repositoryId: VcsRepositoryId
		readonly prNumber: number
		readonly headSha: GitCommitSha
	}) => Effect.Effect<void, ClusterRescheduleError>,
) =>
	PrReviewDebounceEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* PrReviewDebounceEntity.client
			// Keyed by entityId (`orgId:repositoryId:prNumber`) so PRs never interfere across a shared layer.
			const latestHeadsRef = yield* Ref.make(HashMap.empty<string, GitCommitSha | "__cancelled__">())
			return PrReviewDebounceEntity.of({
				SchedulePush: ({ payload }) =>
					Effect.gen(function* () {
						const entityId = prReviewDebounceEntityId(
							payload.orgId,
							payload.repositoryId,
							payload.prNumber,
						)
						yield* Ref.update(latestHeadsRef, (current) =>
							HashMap.set(current, entityId, payload.headSha),
						)
						const client = makeClient(entityId)
						const accepted = yield* enqueueWithRetry(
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
						if (!accepted) {
							return yield* new ClusterRescheduleError({
								entityId,
								dueAt: payload.dueAt,
								message: "Failed to enqueue PrReviewDebounce.FlushPush",
							})
						}
					}),
				FlushPush: ({ payload }) =>
					Effect.gen(function* () {
						const entityId = prReviewDebounceEntityId(
							payload.orgId,
							payload.repositoryId,
							payload.prNumber,
						)
						const latestHeads = yield* Ref.get(latestHeadsRef)
						const latest = HashMap.get(latestHeads, entityId)
						// If another push or close arrived while the entity stayed warm, skip this head
						// and remove a one-shot cancel tombstone so closed PRs do not retain map entries.
						if (Option.isSome(latest) && latest.value !== payload.headSha) {
							if (latest.value === "__cancelled__") {
								yield* Ref.update(latestHeadsRef, (current) =>
									Option.contains(HashMap.get(current, entityId), "__cancelled__")
										? HashMap.remove(current, entityId)
										: current,
								)
							}
							return
						}
						const { retryAfterMs } = yield* runDeferredReview(payload.orgId, payload.jobJson)
						if (retryAfterMs !== null) {
							if (payload.attempt < MAX_DEFERRED_REVIEW_RETRIES) {
								const now = yield* Clock.currentTimeMillis
								const dueAt = Num.sum(
									now,
									Num.ReducerMax.combine(15_000, Math.floor(retryAfterMs)),
								)
								const nextAttempt = Num.increment(payload.attempt)
								const client = makeClient(entityId)
								const accepted = yield* enqueueWithRetry(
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
								if (!accepted) {
									return yield* new ClusterRescheduleError({
										entityId,
										dueAt,
										message: "Failed to enqueue PrReviewDebounce.FlushPush retry",
									})
								}
								return
							}
							yield* Effect.annotateCurrentSpan({ "maple.pr_review.debounce_exhausted": true })
							yield* Effect.logError(
								"[ApiCluster] Settling deferred PR review after max retries",
							).pipe(
								Effect.annotateLogs({
									orgId: payload.orgId,
									repositoryId: payload.repositoryId,
									prNumber: payload.prNumber,
									headSha: payload.headSha,
									attempts: Num.increment(payload.attempt),
								}),
							)
							if (onDeferredReviewExhausted !== undefined) {
								yield* onDeferredReviewExhausted({
									orgId: payload.orgId,
									repositoryId: payload.repositoryId,
									prNumber: payload.prNumber,
									headSha: payload.headSha,
								})
							}
						}
						yield* Ref.update(latestHeadsRef, (current) =>
							Option.contains(HashMap.get(current, entityId), payload.headSha)
								? HashMap.remove(current, entityId)
								: current,
						)
					}),
				Cancel: ({ payload }) => {
					const entityId = prReviewDebounceEntityId(
						payload.orgId,
						payload.repositoryId,
						payload.prNumber,
					)
					return Ref.update(latestHeadsRef, (current) =>
						HashMap.has(current, entityId) ? HashMap.set(current, entityId, "__cancelled__") : current,
					)
				},
			})
		}),
		{ concurrency: 1, maxIdleTime: "5 minutes", disableFatalDefects: true },
	)

// ── 2. VCS Backfill Entity ───────────────────────────────────────────────────────────────────

export class VcsBackfillRunPayload extends Schema.Class<VcsBackfillRunPayload>("VcsBackfillRunPayload")({
	provider: VcsProviderId,
	orgId: Schema.optional(OrgId),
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
	Rpc.make("RunJob", {
		payload: VcsBackfillRunPayload,
		error: ClusterRescheduleError,
	}).annotate(ClusterSchema.Persisted, true),
])

export const vcsBackfillEntityId = (
	provider: VcsProviderId,
	orgId: OrgId | undefined,
	externalInstallationId: string,
	externalRepoId: string,
) => `${orgId ?? provider}:${externalInstallationId}:${externalRepoId}`

export interface VcsClusterJobResult {
	readonly retryAfterMs: number | null
	readonly retryReason?: "rate_limit" | "error"
}

export const makeVcsBackfillEntityLayer = (
	runBackfillJob: (jobJson: string) => Effect.Effect<VcsClusterJobResult>,
	onBackfillExhausted?: (jobJson: string) => Effect.Effect<void>,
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
										provider: payload.provider,
										...Option.match(Option.fromUndefinedOr(payload.orgId), {
											onNone: () => undefined,
											onSome: (orgId) => ({ orgId }),
										}),
										externalRepoId: payload.externalRepoId,
										jobHash: payload.jobHash,
										errorAttempts: nextErrorAttempts,
									}),
									Effect.andThen(
										onBackfillExhausted === undefined
											? Effect.void
											: onBackfillExhausted(payload.jobJson),
									),
								)
							}
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = Num.sum(
										now,
										Num.ReducerMax.combine(15_000, Math.floor(retryAfterMs)),
									)
									const entityId = vcsBackfillEntityId(
										payload.provider,
										payload.orgId,
										payload.externalInstallationId,
										payload.externalRepoId,
									)
									const client = makeClient(entityId)
									return enqueueWithRetry(
										"VcsBackfill.RunJob.retry",
										{
											provider: payload.provider,
											...Option.match(Option.fromUndefinedOr(payload.orgId), {
												onNone: () => undefined,
												onSome: (orgId) => ({ orgId }),
											}),
											externalRepoId: payload.externalRepoId,
											jobHash: payload.jobHash,
											dueAt,
										},
										client.RunJob(
											new VcsBackfillRunPayload({
												provider: payload.provider,
												...Option.match(Option.fromUndefinedOr(payload.orgId), {
													onNone: () => undefined,
													onSome: (orgId) => ({ orgId }),
												}),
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
									).pipe(
										Effect.flatMap((accepted) =>
											accepted
												? Effect.void
												: Effect.fail(
														new ClusterRescheduleError({
															entityId,
															dueAt,
															message:
																"Failed to enqueue VcsBackfill.RunJob retry",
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

export const API_CLUSTER_ENTITIES = [PrReviewDebounceEntity, VcsBackfillEntity] as const

export const makeApiClusterLayers = (handlers: {
	readonly runDeferredReview: (orgId: OrgId, jobJson: string) => Effect.Effect<VcsClusterJobResult>
	readonly onDeferredReviewExhausted?: (input: {
		readonly orgId: OrgId
		readonly repositoryId: VcsRepositoryId
		readonly prNumber: number
		readonly headSha: GitCommitSha
	}) => Effect.Effect<void, ClusterRescheduleError>
	readonly runBackfillJob: (jobJson: string) => Effect.Effect<VcsClusterJobResult>
	readonly onBackfillExhausted?: (jobJson: string) => Effect.Effect<void>
}) =>
	Layer.mergeAll(
		makePrReviewDebounceEntityLayer(handlers.runDeferredReview, handlers.onDeferredReviewExhausted),
		makeVcsBackfillEntityLayer(handlers.runBackfillJob, handlers.onBackfillExhausted),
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
						provider: trigger.provider,
						...Option.match(Option.fromUndefinedOr(trigger.orgId), {
							onNone: () => undefined,
							onSome: (orgId) => ({ orgId }),
						}),
						externalRepoId: trigger.externalRepoId,
						jobHash,
						dueAt,
					},
					makeClient(
						vcsBackfillEntityId(
							trigger.provider,
							trigger.orgId,
							trigger.externalInstallationId,
							trigger.externalRepoId,
						),
					).RunJob(
						new VcsBackfillRunPayload({
							provider: trigger.provider,
							...Option.match(Option.fromUndefinedOr(trigger.orgId), {
								onNone: () => undefined,
								onSome: (orgId) => ({ orgId }),
							}),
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
