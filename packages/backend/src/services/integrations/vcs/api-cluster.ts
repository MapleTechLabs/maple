/**
 * Effect Cluster Entities hosted on `apps/api`:
 *   - `PrReviewDebounceEntity` (`${orgId}:${repositoryId}:${prNumber}`): coalesces bursts of
 *     `synchronize` pushes across the 90-second debounce window before starting a review.
 *   - `VcsBackfillEntity` (`${orgId}:${externalRepoId}`): serializes commit/branch backfills and
 *     rate-limited continuations per repository so retargets never race stale queue messages.
 */
import type { ApiClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { Clock, DateTime, Effect, Layer, Number as Num, Option, PrimaryKey, Ref, Schema } from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

const slotFor = (dueAtMs: number, windowMs: number): string =>
	String(Math.floor(Num.divideUnsafe(dueAtMs, Num.ReducerMax.combine(1_000, windowMs))))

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
	jobJson: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `flush:${this.headSha}`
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
	runDeferredReview: (jobJson: string) => Effect.Effect<void>,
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
						yield* client
							.FlushPush(
								new PrReviewFlushPushPayload({
									orgId: payload.orgId,
									repositoryId: payload.repositoryId,
									prNumber: payload.prNumber,
									headSha: payload.headSha,
									dueAt: payload.dueAt,
									jobJson: payload.jobJson,
								}),
								{ discard: true },
							)
							.pipe(Effect.ignore)
					}),
				FlushPush: ({ payload }) =>
					Effect.gen(function* () {
						const latest = yield* Ref.get(latestHeadRef)
						// If another push arrived while this entity stayed warm, skip the superseded head.
						if (latest !== null && latest !== payload.headSha) return
						yield* runDeferredReview(payload.jobJson)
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
	jobJson: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `backfill:${this.branch ?? "default"}:${this.slot}`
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

export const makeVcsBackfillEntityLayer = (
	runBackfillJob: (jobJson: string) => Effect.Effect<{ readonly retryAfterMs: number | null }>,
) =>
	VcsBackfillEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* VcsBackfillEntity.client
			return VcsBackfillEntity.of({
				RunJob: ({ payload }) =>
					runBackfillJob(payload.jobJson).pipe(
						Effect.flatMap(({ retryAfterMs }) => {
							if (retryAfterMs === null) return Effect.void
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
									return client
										.RunJob(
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
												jobJson: payload.jobJson,
											}),
											{ discard: true },
										)
										.pipe(Effect.ignore)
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
	readonly runDeferredReview: (jobJson: string) => Effect.Effect<void>
	readonly runBackfillJob: (jobJson: string) => Effect.Effect<{ readonly retryAfterMs: number | null }>
}) =>
	Layer.mergeAll(
		makePrReviewDebounceEntityLayer(handlers.runDeferredReview),
		makeVcsBackfillEntityLayer(handlers.runBackfillJob),
	)

/** Dispatches an `ApiClusterTrigger` directly to the local `Sharding` service on `apps/api`. */
export const dispatchApiClusterTrigger = (trigger: ApiClusterTrigger) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		switch (trigger._tag) {
			case "PrReviewPushDebounce": {
				const makeClient = yield* PrReviewDebounceEntity.client
				yield* makeClient(
					prReviewDebounceEntityId(trigger.orgId, trigger.repositoryId, trigger.prNumber),
				)
					.SchedulePush(
						new PrReviewSchedulePushPayload({
							orgId: trigger.orgId,
							repositoryId: trigger.repositoryId,
							prNumber: trigger.prNumber,
							headSha: trigger.headSha,
							dueAt: trigger.dueAt,
							jobJson: trigger.jobJson,
						}),
						{ discard: true },
					)
					.pipe(Effect.ignore)
				return
			}
			case "PrReviewPushCancel": {
				const makeClient = yield* PrReviewDebounceEntity.client
				yield* makeClient(
					prReviewDebounceEntityId(trigger.orgId, trigger.repositoryId, trigger.prNumber),
				)
					.Cancel(
						new PrReviewCancelDebouncePayload({
							orgId: trigger.orgId,
							repositoryId: trigger.repositoryId,
							prNumber: trigger.prNumber,
						}),
						{ discard: true },
					)
					.pipe(Effect.ignore)
				return
			}
			case "VcsBackfill": {
				const makeClient = yield* VcsBackfillEntity.client
				const dueAt = trigger.dueAt ?? now
				yield* makeClient(
					vcsBackfillEntityId(
						trigger.orgId,
						trigger.externalInstallationId,
						trigger.externalRepoId,
					),
				)
					.RunJob(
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
							jobJson: trigger.jobJson,
						}),
						{ discard: true },
					)
					.pipe(Effect.ignore)
				return
			}
		}
	})
