/**
 * The alerting Worker (alchemy single-module form): hosts Effect Cluster Workflows and Entities
 * for fix verifications, status-page custom domains, alert flow wakes, per-destination alert
 * deliveries, escalation member paging, issue escalations, and smart-alerts notifications, plus
 * periodic crons for alert rule evaluation, error ingestion, status page publishing, anomaly
 * detection, maintenance windows, service-map rollups, and hourly cluster reconciliation.
 */
import {
	AiWorker,
	ALERTING_CLUSTER_SECRET,
	authorizeClusterTrigger,
	CLUSTER_TRIGGER_PATH,
	clusterJurisdictionFor,
	MapleDb,
	mapleDbEnv,
	MapleStack,
	mapleWorkerProps,
	SourceMapsBucket,
	StatusSnapshotsBucket,
	StatusSnapshotsKv,
} from "@maple/infra/cloudflare"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { WORKER_PURE_OPTIONS, WORKER_SOURCE_MAP_OUTPUT } from "@maple/infra/worker-build"
import { isolateColoCache, lookupColo } from "@maple/infra/worker-colo"
import { dischargeRuntimeContext, workerEnvLayer } from "@maple/infra/worker-runtime"
import { eventTelemetry, WorkerTelemetry } from "@maple/infra/worker-telemetry"
import { AlertingClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { bindChatSessions } from "@maple/backend/platform/chat-sessions"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { bindEmailSender } from "@maple/backend/platform/email-sender"
import { type ObjectStore, ObjectStoreError } from "@maple/backend/platform/bindings"
import {
	ALERTING_CLUSTER_ENTITIES,
	dispatchAlertingClusterTrigger,
	makeAlertingClusterLayers,
} from "@maple/backend/services/alerts/alerting-cluster"
import * as AlchemyCloudflareCluster from "@effect/platform-cloudflare/AlchemyCloudflareCluster"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { makeRandom } from "alchemy/Random"
import { Cause, Clock, Config, Context, Effect, Number as Num, Option, Ref } from "effect"
import { FetchHttpClient, HttpClient, HttpServerResponse } from "effect/http"
import { alertingConfiguredEnv } from "./resources/env.ts"
import { ALERTING_CRONS, scheduleFor } from "./schedule.ts"
import { ALERTING_HOP_SECRET, authorizeTickRequest, dispatchTick, SELF_BINDING } from "./tick-dispatch.ts"
import { CHAT_ANTICIPATED_ERROR_IDENTIFIERS } from "@maple/chat-platform/anticipated"
import { isAnticipatedAlertingFailure } from "@maple/backend/services/alerts/expected-failures"

export type AlertingWorkerEnv = Record<string, unknown>

/** `__ALCHEMY_RUNTIME__` folds to `true` in the bundle, so the stack-side branch is tree-shaken. */
const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const { stage, region, domains, devEnv, db } = stack
	const ai = yield* AiWorker
	const env = yield* resolveWorkerEnv("alerting", alertingConfiguredEnv(stage, region, domains))
	return {
		main: import.meta.url,
		...mapleWorkerProps("alerting", stack),
		workersDev: false,
		build: { pure: WORKER_PURE_OPTIONS, output: WORKER_SOURCE_MAP_OUTPUT },
		limits: { cpuMs: 300_000 },
		env: {
			...mapleDbEnv(db, "alerting"),
			AI_WORKER: ai,
			[SELF_BINDING]: Cloudflare.Workers.Self,
			[ALERTING_HOP_SECRET]: yield* makeRandom("AlertingHopSecret"),
			[ALERTING_CLUSTER_SECRET]:
				stack.clusterTriggerSecrets?.alerting ?? (yield* makeRandom("AlertingClusterSecret")),
			...env,
			...devEnv,
		},
	}
})

const CronGate = Config.all({
	environment: Config.option(Config.String("MAPLE_ENVIRONMENT")),
	allowNonProd: Config.option(Config.String("MAPLE_ALERTING_ALLOW_NONPROD")),
})

const cronGateFor = (env: Record<string, unknown>) =>
	CronGate.pipe(
		Effect.map(({ environment, allowNonProd }) => ({
			environment,
			enabled:
				Option.contains(environment, "production") ||
				Option.contains(allowNonProd, "1") ||
				Option.contains(allowNonProd, "true"),
		})),
		Effect.orElseSucceed(() => ({ environment: Option.none<string>(), enabled: false })),
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(workerEnvLayer(env)),
	)

const readOnlyObjectStore = (client: Cloudflare.R2.ReadBucketClient): ObjectStore => ({
	getBytes: (key) =>
		dischargeRuntimeContext(client.get(key)).pipe(
			Effect.flatMap((object) =>
				object === null ? Effect.succeed(Option.none<Uint8Array>()) : Effect.asSome(object.bytes()),
			),
			Effect.mapError((error) => new ObjectStoreError({ message: error.message, cause: error.cause })),
		),
})

class FireEnv extends Context.Service<FireEnv, Record<string, unknown>>()("@maple/alerting/FireEnv") {}

const telemetryOptions = {
	serviceName: "alerting",
	anticipatedErrorIdentifiers: CHAT_ANTICIPATED_ERROR_IDENTIFIERS,
	isAnticipatedError: isAnticipatedAlertingFailure,
}
const wakeTelemetry = eventTelemetry(telemetryOptions)

export default class Alerting extends Cloudflare.Worker<Alerting>()(
	"alerting",
	props,
	Effect.gen(function* () {
		const scheduled = yield* cachedRecoverable(Effect.promise(() => import("./scheduled")))
		yield* MapleDb
		const email = yield* bindEmailSender
		const chatSessions = yield* bindChatSessions
		const statusKv = yield* Cloudflare.KV.ReadWriteNamespace(StatusSnapshotsKv)
		const statusBucket = yield* Cloudflare.R2.ReadWriteBucket(StatusSnapshotsBucket)
		const sourceMapsClient = yield* Cloudflare.R2.ReadBucket(SourceMapsBucket)
		const sourceMaps = readOnlyObjectStore(sourceMapsClient)
		const symbolicator = yield* cachedRecoverable(
			Effect.gen(function* () {
				const { makeStackSymbolicator } = yield* scheduled
				const env = yield* FireEnv
				return yield* makeStackSymbolicator(env, sourceMaps)
			}),
		)
		const loggedNonProdSkip = yield* Ref.make(false)
		const http = yield* HttpClient.HttpClient
		const isolateColo = yield* isolateColoCache(
			lookupColo().pipe(Effect.provideService(HttpClient.HttpClient, http)),
		)

		const environment = yield* Cloudflare.WorkerEnvironment
		const jurisdiction = yield* clusterJurisdictionFor(environment)

		// Mutable ref populated immediately once `AlchemyCloudflareCluster.make` completes, so entity
		// handlers and cron lanes can wake sibling alerting entities in-process without an HTTP hop.
		const wakeTriggerRef = yield* Ref.make<(trigger: AlertingClusterTrigger) => Effect.Effect<boolean>>(
			() => Effect.succeed(false),
		)
		const localClusterWake = {
			trigger: (payload: AlertingClusterTrigger) =>
				Effect.flatMap(Ref.get(wakeTriggerRef), (fn) => fn(payload)),
		}

		const clusterDeps = Effect.gen(function* () {
			const [kv, bucket] = yield* dischargeRuntimeContext(Effect.all([statusKv.raw, statusBucket.raw]))
			return {
				env: environment,
				email,
				chatSessions,
				statusPages: Option.some({ kv, bucket }),
				clusterWake: Option.some(localClusterWake),
			}
		})

		const retryNextAt = (delayMs: number): Effect.Effect<{ readonly nextAtMs: number | null }> =>
			Clock.currentTimeMillis.pipe(Effect.map((now) => ({ nextAtMs: Num.sum(now, delayMs) })))
		const retryWakeAt = (delayMs: number): Effect.Effect<{ readonly nextWakeAt: number | null }> =>
			Clock.currentTimeMillis.pipe(Effect.map((now) => ({ nextWakeAt: Num.sum(now, delayMs) })))

		const withEntityBoundary = <A, E>(
			spanName: string,
			attributes: Record<string, string>,
			disabledFallback: A,
			retryFallback: Effect.Effect<A>,
			effect: Effect.Effect<A, E>,
		): Effect.Effect<A> =>
			Effect.gen(function* () {
				if (!(yield* cronGateFor(environment)).enabled) return disabledFallback
				return yield* effect
			}).pipe(
				Effect.timeout("4 minutes"),
				Effect.withSpan(spanName, { attributes }),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning(`[AlertingCluster] ${spanName} failed`).pipe(
								Effect.annotateLogs({ ...attributes, cause: summarizeCause(cause) }),
								Effect.andThen(retryFallback),
							),
				),
				// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Durable Object entity boundary
				Effect.provide(wakeTelemetry),
				Effect.provideService(Cloudflare.WorkerEnvironment, environment),
			)

		const clusterLayer = makeAlertingClusterLayers({
			fixVerification: (orgId, verificationId) =>
				withEntityBoundary(
					"alerting.cluster.fix_verification",
					{ "maple.org_id": orgId, "maple.verification.id": verificationId },
					{ nextAtMs: null },
					retryNextAt(60_000),
					Effect.gen(function* () {
						const { runFixVerificationWake } = yield* scheduled
						const deps = yield* clusterDeps
						return yield* runFixVerificationWake(deps, orgId, verificationId)
					}),
				),
			customDomain: (input) =>
				withEntityBoundary(
					"alerting.cluster.custom_domain",
					{
						"maple.org_id": input.orgId,
						"maple.status_page.id": input.pageId,
						"maple.status_page.hostname": input.hostname,
					},
					{ nextAtMs: null },
					retryNextAt(60_000),
					Effect.gen(function* () {
						const { runCustomDomainWake } = yield* scheduled
						const deps = yield* clusterDeps
						return yield* runCustomDomainWake(deps, input)
					}),
				),
			alertFlowRun: (orgId, runId, options) =>
				withEntityBoundary(
					"alerting.cluster.alert_flow_run",
					{ "maple.org_id": orgId, "maple.alert_flow.run_id": runId },
					{ nextWakeAt: null },
					retryWakeAt(60_000),
					Effect.gen(function* () {
						const { runAlertFlowWake } = yield* scheduled
						const deps = yield* clusterDeps
						return yield* runAlertFlowWake(deps, orgId, runId, options)
					}),
				),
			alertDelivery: (orgId, destinationId) =>
				withEntityBoundary(
					"alerting.cluster.alert_delivery",
					{ "maple.org_id": orgId, "maple.delivery.destination_id": destinationId },
					{ nextAtMs: null },
					retryNextAt(30_000),
					Effect.gen(function* () {
						const { runAlertDeliveryWake } = yield* scheduled
						const deps = yield* clusterDeps
						return yield* runAlertDeliveryWake(deps, orgId, destinationId)
					}),
				),
			alertMemberDelivery: (orgId) =>
				withEntityBoundary(
					"alerting.cluster.alert_member_delivery",
					{ "maple.org_id": orgId },
					{ nextAtMs: null },
					retryNextAt(30_000),
					Effect.gen(function* () {
						const { runAlertMemberDeliveryWake } = yield* scheduled
						const deps = yield* clusterDeps
						return yield* runAlertMemberDeliveryWake(deps, orgId)
					}),
				),
			issueEscalation: (orgId, escalationId) =>
				withEntityBoundary(
					"alerting.cluster.issue_escalation",
					{ "maple.org_id": orgId, "maple.escalation.id": escalationId },
					{ nextAtMs: null },
					retryNextAt(60_000),
					Effect.gen(function* () {
						const { runIssueEscalationWake } = yield* scheduled
						const deps = yield* clusterDeps
						return yield* runIssueEscalationWake(deps, orgId, escalationId)
					}),
				),
			smartAlerts: (orgId) =>
				withEntityBoundary(
					"alerting.cluster.smart_alerts",
					{ "maple.org_id": orgId },
					{ nextAtMs: null },
					retryNextAt(60_000),
					Effect.gen(function* () {
						const { runSmartAlertsWake } = yield* scheduled
						const deps = yield* clusterDeps
						return yield* runSmartAlertsWake(deps, orgId)
					}),
				),
		})

		// @effect-diagnostics-next-line experimentalApiUsage:off -- Cloudflare adapter pinned alongside Effect
		const cluster = yield* AlchemyCloudflareCluster.make({
			entities: [...ALERTING_CLUSTER_ENTITIES],
			jurisdiction,
			layer: clusterLayer,
		})

		yield* Ref.set(wakeTriggerRef, (trigger) => cluster.provide(dispatchAlertingClusterTrigger(trigger)))

		const runTick = (cron: string, lane: string, env: Record<string, unknown>) =>
			Effect.gen(function* () {
				const { runScheduled } = yield* scheduled
				const stacks = yield* symbolicator.pipe(Effect.provideService(FireEnv, env))
				const [kv, bucket] = yield* dischargeRuntimeContext(
					Effect.all([statusKv.raw, statusBucket.raw]),
				)
				yield* runScheduled(
					cron,
					lane,
					env,
					email,
					chatSessions,
					Option.some({ kv, bucket }),
					Option.some(stacks),
					Option.some(localClusterWake),
					(triggers) =>
						cluster.provide(
							Effect.forEach(triggers, dispatchAlertingClusterTrigger, {
								concurrency: 4,
								discard: true,
							}),
						),
				)
			}).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.void
						: Effect.logError("Alerting scheduled run failed", cause).pipe(
								Effect.annotateLogs({
									"maple.alerting.cron": cron,
									"maple.alerting.lane": lane,
								}),
							),
				),
			)

		const dispatchLane = (cron: string, lane: string, env: Record<string, unknown>) =>
			dispatchTick(cron, lane, env).pipe(
				Effect.andThen(Effect.annotateCurrentSpan("maple.alerting.dispatch", "placed")),
				Effect.as(false),
				Effect.catchTags({
					"@maple/alerting/errors/TickDispatchUnavailable": () =>
						Effect.annotateCurrentSpan("maple.alerting.dispatch", "inline").pipe(Effect.as(true)),
					"@maple/alerting/errors/TickDispatchError": (error) =>
						Effect.logError("Placed alerting tick failed", error).pipe(
							Effect.annotateLogs({ "maple.alerting.cron": cron, "maple.alerting.lane": lane }),
							Effect.andThen(Effect.annotateCurrentSpan("maple.alerting.dispatch", "failed")),
							Effect.as(false),
						),
				}),
				Effect.withSpan("alerting.lane", {
					attributes: { "maple.alerting.cron": cron, "maple.alerting.lane": lane },
				}),
			)

		const onFire = (controller: ScheduledController) =>
			Effect.gen(function* () {
				const env = yield* Cloudflare.WorkerEnvironment
				const gate = yield* cronGateFor(env)
				if (!gate.enabled) {
					if (!(yield* Ref.getAndSet(loggedNonProdSkip, true))) {
						yield* Effect.logInfo("Skipping alerting crons on non-production stage").pipe(
							Effect.annotateLogs({
								"maple.environment": Option.getOrElse(gate.environment, () => "unset"),
								hint: "set MAPLE_ALERTING_ALLOW_NONPROD=1 to run them here",
							}),
						)
					}
					return
				}
				const schedule = scheduleFor(controller.cron)
				if (schedule === undefined) {
					return yield* Effect.logWarning("Skipping unknown alerting cron schedule").pipe(
						Effect.annotateLogs({ cron: controller.cron }),
					)
				}
				const fireColo = yield* isolateColo
				const inline = yield* Effect.filter(
					schedule.lanes,
					(lane) =>
						dispatchLane(controller.cron, lane, env).pipe(
							Effect.annotateSpans("maple.alerting.fire_colo", fireColo),
						),
					{ concurrency: 6 },
				)
				yield* Effect.forEach(
					inline,
					(lane) =>
						runTick(controller.cron, lane, env).pipe(
							Effect.annotateSpans({
								"maple.alerting.dispatch": "inline",
								"maple.colo": fireColo,
							}),
						),
					{ discard: true },
				)
			})

		// Reached only through private Service Bindings (`SELF_BINDING` / `ALERTING_WORKER`).
		const fetch = Effect.gen(function* () {
			const request = yield* Cloudflare.Request
			const env = yield* Cloudflare.WorkerEnvironment
			if (new URL(request.url).pathname === CLUSTER_TRIGGER_PATH) {
				const trigger = yield* authorizeClusterTrigger(
					request,
					env,
					ALERTING_CLUSTER_SECRET,
					AlertingClusterTrigger,
				)
				if ((yield* cronGateFor(env)).enabled) {
					const accepted = yield* cluster.provide(dispatchAlertingClusterTrigger(trigger)).pipe(
						Effect.withSpan("alerting.cluster.trigger", {
							attributes: { "maple.cluster.trigger_tag": trigger._tag },
						}),
					)
					if (!accepted) return HttpServerResponse.empty({ status: 503 })
				}
				return HttpServerResponse.empty({ status: 202 })
			}
			const tick = yield* authorizeTickRequest(request, env)
			const colo = yield* isolateColo
			yield* runTick(tick.cron, tick.lane, env).pipe(
				Effect.annotateSpans({
					"maple.alerting.dispatch": "placed",
					"maple.alerting.lane": tick.lane,
					"maple.colo": colo,
				}),
			)
			return HttpServerResponse.empty({ status: 204 })
		}).pipe(
			Effect.catchTags({
				"@maple/alerting/errors/TickRequestRefused": ({ status }) =>
					Effect.succeed(HttpServerResponse.empty({ status })),
				"@maple/infra/ClusterTriggerRefused": ({ status }) =>
					Effect.succeed(HttpServerResponse.empty({ status })),
			}),
		)

		yield* Effect.forEach(ALERTING_CRONS, (cron) => Cloudflare.Workers.cron(cron, onFire), {
			discard: true,
		})

		return { fetch }
	}).pipe(
		Effect.provide([
			Cloudflare.Hyperdrive.ConnectBinding,
			Cloudflare.Email.SendBinding,
			Cloudflare.KV.ReadWriteNamespaceBinding,
			Cloudflare.R2.ReadWriteBucketBinding,
			Cloudflare.R2.ReadBucketBinding,
			Cloudflare.Workers.CronEventSourceLive,
			FetchHttpClient.layer,
			WorkerTelemetry(telemetryOptions),
		]),
	),
) {}
