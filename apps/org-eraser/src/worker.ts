/**
 * The org-eraser Worker: hosts `OrgErasureEntity` on Effect Cluster to erase what deleted
 * organizations left outside Postgres (chat session DOs, R2 replay blobs, source maps, and
 * warehouse rows). Serves only private Service Binding cluster triggers (no public route, no
 * workers.dev URL, internet requests refused with 404).
 */
import {
	authorizeClusterTrigger,
	CLUSTER_TRIGGER_PATH,
	clusterJurisdictionFor,
	MapleDb,
	mapleDbEnv,
	MapleStack,
	mapleWorkerProps,
	ORG_ERASER_CLUSTER_SECRET,
	ReplayBlobs,
	SourceMapsBucket,
} from "@maple/infra/cloudflare"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { WORKER_PURE_OPTIONS } from "@maple/infra/worker-build"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import { eventTelemetry, WorkerTelemetry } from "@maple/infra/worker-telemetry"
import { OrgEraserClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { bindChatSessions } from "@maple/backend/platform/chat-sessions"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	dispatchOrgErasureTrigger,
	makeOrgErasureEntityLayer,
	OrgErasureEntity,
} from "@maple/backend/services/org/org-erasure-workflow"
import type { OrgId } from "@maple/primitives"
import * as AlchemyCloudflareCluster from "@effect/platform-cloudflare/AlchemyCloudflareCluster"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { makeRandom } from "alchemy/Random"
import { Cause, Clock, Config, Effect, Number as Num, Option } from "effect"
import { HttpServerResponse } from "effect/http"
import { orgEraserConfiguredEnv } from "./resources/env.ts"

/** Hourly reconcile pass to seed any pre-existing `org_erasures` rows into `OrgErasureEntity`. */
export const ORG_ERASER_CRON = "0 * * * *"

const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const { stage, region, devEnv, db } = stack
	const env = yield* resolveWorkerEnv("org-eraser", orgEraserConfiguredEnv(stage, region))
	return {
		main: import.meta.url,
		...mapleWorkerProps("org-eraser", stack),
		workersDev: false,
		build: { pure: WORKER_PURE_OPTIONS },
		env: {
			// alerting's pool: both are background consumers, and this one is small.
			...mapleDbEnv(db, "alerting"),
			[ORG_ERASER_CLUSTER_SECRET]:
				stack.clusterTriggerSecrets?.orgEraser ?? (yield* makeRandom("OrgEraserClusterSecret")),
			...env,
			...devEnv,
		},
	}
})

/** Production only: other stages share live org data, and erasing it is not theirs to do. */
const isProduction = (env: Record<string, unknown>) =>
	Config.option(Config.String("MAPLE_ENVIRONMENT")).pipe(
		Effect.map((environment) => Option.contains(environment, "production")),
		Effect.orElseSucceed(() => false),
		// The fire's env is the boundary this config belongs to.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(workerEnvLayer(env)),
	)

const telemetryOptions = { serviceName: "org-eraser" }
const wakeTelemetry = eventTelemetry(telemetryOptions)

export default class OrgEraser extends Cloudflare.Worker<OrgEraser>()(
	"org-eraser",
	props,
	Effect.gen(function* () {
		const tick = yield* cachedRecoverable(Effect.promise(() => import("./tick")))
		yield* MapleDb
		const chatSessions = yield* bindChatSessions
		const replayBlobs = yield* Cloudflare.R2.ReadWriteBucket(ReplayBlobs)
		const sourceMaps = yield* Cloudflare.R2.ReadWriteBucket(SourceMapsBucket)

		const environment = yield* Cloudflare.WorkerEnvironment
		const jurisdiction = yield* clusterJurisdictionFor(environment)

		// @effect-diagnostics-next-line experimentalApiUsage:off -- Cloudflare adapter pinned alongside Effect
		const cluster = yield* AlchemyCloudflareCluster.make({
			entities: [OrgErasureEntity],
			jurisdiction,
			layer: makeOrgErasureEntityLayer((orgId) =>
				Effect.gen(function* () {
					if (!(yield* isProduction(environment))) return { nextAtMs: null }
					const { runOrgStep } = yield* tick
					return yield* runOrgStep(environment, chatSessions, replayBlobs, sourceMaps, orgId)
				}).pipe(
					Effect.timeout("4 minutes"),
					Effect.withSpan("org_eraser.cluster.step", { attributes: { "maple.org_id": orgId } }),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logError("Org erasure entity step failed").pipe(
									Effect.annotateLogs({ orgId, cause: summarizeCause(cause) }),
									Effect.andThen(
										Clock.currentTimeMillis.pipe(
											Effect.map((now) => ({
												nextAtMs: Num.sum(now, Num.multiply(5, 60_000)),
											})),
										),
									),
								),
					),
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Durable Object entity boundary
					Effect.provide(wakeTelemetry),
					Effect.provideService(Cloudflare.WorkerEnvironment, environment),
				),
			),
		})

		const enqueueOrgErasure = (orgId: OrgId, source: "reconcile" | "trigger") =>
			cluster.provide(dispatchOrgErasureTrigger(orgId)).pipe(
				Effect.withSpan("org_eraser.cluster.enqueue", {
					attributes: { "maple.org_id": orgId, "maple.org_erasure.source": source },
				}),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("Failed to enqueue org erasure wake").pipe(
								Effect.annotateLogs({
									orgId,
									source,
									cause: summarizeCause(cause),
								}),
								Effect.as(false),
							),
				),
			)

		const onFire = () =>
			Effect.gen(function* () {
				const env = yield* Cloudflare.WorkerEnvironment
				if (!(yield* isProduction(env))) return
				const { listPendingOrgs } = yield* tick
				const orgs = yield* listPendingOrgs(env, chatSessions, replayBlobs, sourceMaps)
				yield* Effect.forEach(orgs, (orgId) => enqueueOrgErasure(orgId, "reconcile"), {
					concurrency: 4,
					discard: true,
				})
			}).pipe(
				Effect.withSpan("org_eraser.reconcile"),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.void
						: Effect.logError("Org erasure reconcile failed", cause),
				),
			)

		yield* Cloudflare.Workers.cron(ORG_ERASER_CRON, onFire)

		const fetch = Effect.gen(function* () {
			const request = yield* Cloudflare.Request
			const env = yield* Cloudflare.WorkerEnvironment
			if (new URL(request.url).pathname === CLUSTER_TRIGGER_PATH) {
				const trigger = yield* authorizeClusterTrigger(
					request,
					env,
					ORG_ERASER_CLUSTER_SECRET,
					OrgEraserClusterTrigger,
				)
				if (yield* isProduction(env)) {
					const accepted = yield* enqueueOrgErasure(trigger.orgId, "trigger")
					if (!accepted) return HttpServerResponse.empty({ status: 503 })
				}
				return HttpServerResponse.empty({ status: 202 })
			}
			return HttpServerResponse.empty({ status: 404 })
		}).pipe(
			Effect.catchTag("@maple/infra/ClusterTriggerRefused", ({ status }) =>
				Effect.succeed(HttpServerResponse.empty({ status })),
			),
		)

		return { fetch }
	}).pipe(
		Effect.provide([
			Cloudflare.Hyperdrive.ConnectBinding,
			Cloudflare.R2.ReadWriteBucketBinding,
			Cloudflare.Workers.CronEventSourceLive,
			WorkerTelemetry(telemetryOptions),
		]),
	),
) {}
