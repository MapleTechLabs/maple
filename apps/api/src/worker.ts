/**
 * The api Worker (alchemy single-module form): both the resource the root stack
 * yields and the init the deployed isolate runs. Hosted classes (ClickHouseSchemaApplyWorkflow
 * and Effect Cluster's PrReviewDebounceEntity + VcsBackfillEntity) are exported from the
 * generated entry because the init yields them.
 */
import {
	AiWorker,
	ALERTING_CLUSTER_BINDING,
	ALERTING_CLUSTER_SECRET,
	AlertingWorker,
	clusterJurisdictionFor,
	createMapleAwsOidcKey,
	createMapleDeviceTokenKey,
	mapleDbEnv,
	MapleStack,
	mapleWorkerProps,
	ORG_ERASER_CLUSTER_BINDING,
	ORG_ERASER_CLUSTER_SECRET,
	OrgEraserWorker,
	POLLERS_CLUSTER_BINDING,
	POLLERS_CLUSTER_SECRET,
	PollersWorker,
	SandboxWorker,
	SecurityAuditWorker,
} from "@maple/infra/cloudflare"
import { WORKER_PURE_OPTIONS } from "@maple/infra/worker-build"
import { IsolateAge } from "@maple/infra/isolate-age"
import { isolateContext } from "@maple/infra/worker-http"
import { WorkerTelemetry } from "@maple/infra/worker-telemetry"
import { ClusterRescheduleError } from "@maple/backend/platform/cluster-entity"
import { type ApiClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	API_CLUSTER_ENTITIES,
	dispatchApiClusterTrigger,
	makeApiClusterLayers,
	prReviewDebounceEntityId,
} from "@maple/backend/services/integrations/vcs/api-cluster"
import { PullRequestEventJob } from "@maple/domain/http"
import type { GitCommitSha, VcsRepositoryId } from "@maple/domain/vcs"
import type { OrgId } from "@maple/primitives"
import { PrReviewService } from "@maple/backend/services/pr-review/PrReviewService"
import { VcsSyncService } from "@maple/backend/services/integrations/vcs/VcsSyncService"
import * as AlchemyCloudflareCluster from "@effect/platform-cloudflare/AlchemyCloudflareCluster"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { makeRandom } from "alchemy/Random"
import * as AlchemyTelemetry from "alchemy/Telemetry"
import { Cause, Effect, Layer, Number as Num, Option, Ref, Schema } from "effect"
import { makeVcsSyncIsolateCaches } from "@maple/backend/services/integrations/vcs/vcs-sync-isolate-caches"
import { ApiObservabilityLive } from "./http/api-observability"
import { apiTelemetryOptions } from "./telemetry-options"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { apiConfiguredEnv } from "./resources/env"
import { ApiBindingsLive, apiPorts, bindApiClients } from "./worker/bindings"
import { registerQueueConsumers } from "./worker/consumers"
import { registerCrons } from "./worker/crons"
import { runEvent } from "./worker/events"
import { makeAppGraphs, makeFetch } from "./worker/http"
import { vcsSyncModule } from "./worker/modules"
import { vcsSyncBatchRoute } from "./worker/vcs-sync"
import { SELF_BINDING, VCS_SYNC_HOP_SECRET, vcsSyncTelemetry } from "./worker/vcs-sync-dispatch"
import ClickHouseSchemaApplyWorkflow from "./workflows/ClickHouseSchemaApplyWorkflow"

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** `__ALCHEMY_RUNTIME__` folds to `true` in the bundle, so the stack-side branch is tree-shaken. */
const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const { stage, region, domains, devEnv, db } = stack
	const ai = yield* AiWorker
	const securityAudit = yield* SecurityAuditWorker
	const sandbox = yield* Effect.serviceOption(SandboxWorker)
	const alerting = yield* Effect.serviceOption(AlertingWorker)
	const pollers = yield* Effect.serviceOption(PollersWorker)
	const orgEraser = yield* Effect.serviceOption(OrgEraserWorker)
	const configuredEnv = yield* resolveWorkerEnv(
		"api",
		apiConfiguredEnv(stage, region, domains, { sandbox: stack.profile.deploys.sandbox }),
	)
	const clusterSecrets = stack.clusterTriggerSecrets
	return {
		main: import.meta.url,
		...mapleWorkerProps("api", stack),
		workersDev: true,
		build: { output: { strictExecutionOrder: false }, pure: WORKER_PURE_OPTIONS },
		...(domains.api === undefined ? undefined : { domain: domains.api }),
		env: {
			...mapleDbEnv(db, "api"),
			AI_WORKER: ai,
			SECURITY_AUDIT_WORKER: securityAudit,
			...(Option.isSome(sandbox) ? { SANDBOX: sandbox.value } : undefined),
			...(Option.isSome(alerting) ? { [ALERTING_CLUSTER_BINDING]: alerting.value } : undefined),
			...(Option.isSome(pollers) ? { [POLLERS_CLUSTER_BINDING]: pollers.value } : undefined),
			...(Option.isSome(orgEraser) ? { [ORG_ERASER_CLUSTER_BINDING]: orgEraser.value } : undefined),
			...Option.match(Option.fromUndefinedOr(clusterSecrets), {
				onNone: () => undefined,
				onSome: (secrets) => ({
					[ALERTING_CLUSTER_SECRET]: secrets.alerting,
					[POLLERS_CLUSTER_SECRET]: secrets.pollers,
					[ORG_ERASER_CLUSTER_SECRET]: secrets.orgEraser,
				}),
			}),
			[SELF_BINDING]: Cloudflare.Workers.Self,
			[VCS_SYNC_HOP_SECRET]: yield* makeRandom("VcsSyncHopSecret"),
			...configuredEnv,
			...Option.match(Option.fromUndefinedOr(stack.shadowToken), {
				onNone: () => undefined,
				onSome: (token) => ({ SHADOW_INTERNAL_TOKEN: token }),
			}),
			...(yield* createMapleAwsOidcKey),
			...(yield* createMapleDeviceTokenKey),
			...devEnv,
		},
	}
})

export default class MapleApi extends Cloudflare.Worker<MapleApi>()(
	"api",
	props,
	Effect.gen(function* () {
		const schemaApply = yield* ClickHouseSchemaApplyWorkflow
		const clients = yield* bindApiClients
		const env = yield* Cloudflare.WorkerEnvironment
		const jurisdiction = yield* clusterJurisdictionFor(env)

		const apiWakeRef = yield* Ref.make<(trigger: ApiClusterTrigger) => Effect.Effect<boolean>>(() =>
			Effect.succeed(false),
		)
		const localApiClusterWake = {
			trigger: (payload: ApiClusterTrigger) => Effect.flatMap(Ref.get(apiWakeRef), (fn) => fn(payload)),
		}

		const ports = apiPorts(clients, schemaApply, env, localApiClusterWake)
		const vcsSyncCaches = yield* makeVcsSyncIsolateCaches

		const executeVcsClusterJob = (jobJson: string, spanName: string) =>
			Effect.gen(function* () {
				const raw = decodeJson(jobJson)
				if (Option.isNone(raw)) {
					yield* Effect.annotateCurrentSpan({ "maple.cluster.decode_failed": true })
					yield* Effect.logWarning(
						`[ApiCluster] Dropping undecodable job payload in ${spanName}`,
					).pipe(Effect.annotateLogs({ spanName, payloadBytes: jobJson.length }))
					return { retryAfterMs: null as number | null }
				}
				const { VcsSyncLive } = yield* vcsSyncModule
				const layer = VcsSyncLive.pipe(
					Layer.provide(vcsSyncCaches),
					Layer.provideMerge(vcsSyncTelemetry),
					Layer.provideMerge(ports),
				)
				return yield* runEvent(
					VcsSyncService.use((vcs) => vcs.processMessage(raw.value)),
					layer,
				).pipe(
					Effect.as({ retryAfterMs: null as number | null }),
					Effect.catchTags({
						"@maple/http/errors/VcsRateLimitedError": (error) =>
							Effect.succeed({
								retryAfterMs: Num.multiply(error.retryAfterSeconds, 1000),
								retryReason: "rate_limit" as const,
							}),
					}),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning(`[ApiCluster] ${spanName} failed`).pipe(
									Effect.annotateLogs({ cause: summarizeCause(cause) }),
									Effect.as({ retryAfterMs: 60_000, retryReason: "error" as const }),
								),
					),
				)
			}).pipe(Effect.withSpan(spanName))

		const decodePullRequestEvent = Schema.decodeUnknownOption(PullRequestEventJob)

		const executeDeferredReview = (orgId: OrgId, jobJson: string) =>
			Effect.gen(function* () {
				const raw = decodeJson(jobJson)
				const job = Option.flatMap(raw, decodePullRequestEvent)
				if (Option.isNone(job)) {
					yield* Effect.annotateCurrentSpan({ "maple.cluster.decode_failed": true })
					yield* Effect.logWarning(
						"[ApiCluster] Dropping undecodable deferred review payload",
					).pipe(Effect.annotateLogs({ orgId, payloadBytes: jobJson.length }))
					return { retryAfterMs: null as number | null }
				}
				const { PrReviewDeferredLive } = yield* vcsSyncModule
				const layer = PrReviewDeferredLive.pipe(
					Layer.provide(vcsSyncCaches),
					Layer.provideMerge(vcsSyncTelemetry),
					Layer.provideMerge(ports),
				)
				return yield* runEvent(
					PrReviewService.use((reviews) => reviews.onPullRequestEvent(orgId, job.value)),
					layer,
				).pipe(
					Effect.map((outcome) =>
						outcome.outcome === "failed"
							? { retryAfterMs: 60_000, retryReason: "error" as const }
							: { retryAfterMs: null as number | null },
					),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("[ApiCluster] api.cluster.pr_review_debounce failed").pipe(
									Effect.annotateLogs({ orgId, cause: summarizeCause(cause) }),
									Effect.as({ retryAfterMs: 60_000, retryReason: "error" as const }),
								),
					),
				)
			}).pipe(
				Effect.withSpan("api.cluster.pr_review_debounce", { attributes: { "maple.org_id": orgId } }),
			)

		const recordExhaustedBackfill = (jobJson: string) =>
			Effect.gen(function* () {
				const raw = decodeJson(jobJson)
				if (Option.isNone(raw)) return
				const { VcsSyncLive } = yield* vcsSyncModule
				const layer = VcsSyncLive.pipe(
					Layer.provide(vcsSyncCaches),
					Layer.provideMerge(vcsSyncTelemetry),
					Layer.provideMerge(ports),
				)
				yield* runEvent(
					VcsSyncService.use((vcs) => vcs.recordExhaustedFailure(raw.value)),
					layer,
				)
			}).pipe(
				Effect.withSpan("api.cluster.vcs_backfill.exhausted"),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("[ApiCluster] Failed to record exhausted backfill failure").pipe(
								Effect.annotateLogs({ cause: summarizeCause(cause) }),
							),
				),
			)

		const settleExhaustedDeferredReview = (input: {
			readonly orgId: OrgId
			readonly repositoryId: VcsRepositoryId
			readonly prNumber: number
			readonly headSha: GitCommitSha
		}) =>
			Effect.gen(function* () {
				const { PrReviewDeferredLive } = yield* vcsSyncModule
				const layer = PrReviewDeferredLive.pipe(
					Layer.provide(vcsSyncCaches),
					Layer.provideMerge(vcsSyncTelemetry),
					Layer.provideMerge(ports),
				)
				yield* runEvent(
					PrReviewService.use((reviews) =>
						reviews.settleExhaustedDeferredReview(
							input.orgId,
							input.repositoryId,
							input.prNumber,
							input.headSha,
						),
					),
					layer,
				)
			}).pipe(
				Effect.withSpan("api.cluster.pr_review_debounce.exhausted", {
					attributes: { "maple.org_id": input.orgId },
				}),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("[ApiCluster] Failed to settle exhausted deferred PR review").pipe(
								Effect.annotateLogs({
									orgId: input.orgId,
									repositoryId: input.repositoryId,
									prNumber: input.prNumber,
									headSha: input.headSha,
									cause: summarizeCause(cause),
								}),
								Effect.andThen(
									Effect.fail(
										new ClusterRescheduleError({
											entityId: prReviewDebounceEntityId(
												input.orgId,
												input.repositoryId,
												input.prNumber,
											),
											dueAt: 0,
											message: "Failed to settle exhausted deferred PR review",
										}),
									),
								),
							),
				),
			)

		// @effect-diagnostics-next-line experimentalApiUsage:off -- Cloudflare adapter pinned alongside Effect
		const cluster = yield* AlchemyCloudflareCluster.make({
			entities: [...API_CLUSTER_ENTITIES],
			jurisdiction,
			layer: makeApiClusterLayers({
				runDeferredReview: executeDeferredReview,
				onDeferredReviewExhausted: settleExhaustedDeferredReview,
				runBackfillJob: (jobJson) => executeVcsClusterJob(jobJson, "api.cluster.vcs_backfill"),
				onBackfillExhausted: recordExhaustedBackfill,
			}),
		})

		yield* Ref.set(apiWakeRef, (trigger) => cluster.provide(dispatchApiClusterTrigger(trigger)))

		const context = yield* Effect.context()
		const isolate = isolateContext(context)
		const { app, queryApp } = yield* makeAppGraphs(isolate, ports)
		yield* registerCrons(ports)
		yield* registerQueueConsumers(ports, env, vcsSyncCaches)
		return {
			fetch: yield* makeFetch(app, ports, queryApp, vcsSyncBatchRoute(ports, env, vcsSyncCaches)),
		}
	}).pipe(
		Effect.provide([
			ApiBindingsLive,
			IsolateAge.layer,
			Cloudflare.Workers.CronEventSourceLive,
			Cloudflare.Queues.EventSourceLive,
			WorkerTelemetry(apiTelemetryOptions),
			AlchemyTelemetry.layer(ApiObservabilityLive),
		]),
	),
) {}
