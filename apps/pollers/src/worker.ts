/**
 * The pollers Worker (alchemy single-module form): hosts Effect Cluster Entities and Workflows for
 * all third-party integration pollers, Search Console imports, cloud cost syncs, migrations' history
 * imports, and post-merge PR reviews, plus periodic sweep crons (digests, session checks, secret reseal, first data, and hourly
 * cluster reconciliation). Ticks and entity handlers live in `./scheduled`, imported lazily to keep
 * the backend graph off startup.
 */
import {
	CLUSTER_TRIGGER_PATH,
	clusterJurisdictionFor,
	createMapleAwsOidcKey,
	handleClusterTriggerRequest,
	MapleDb,
	mapleDbEnv,
	MapleStack,
	mapleWorkerProps,
	MigrationUploadsBucket,
	POLLERS_CLUSTER_SECRET,
	productionGateFor,
} from "@maple/infra/cloudflare"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { mapleWorkerBuild } from "@maple/infra/worker-build"
import { isolateColoCache, lookupColo } from "@maple/infra/worker-colo"
import { eventTelemetry, WorkerTelemetry } from "@maple/infra/worker-telemetry"
import { integrationPollerTargetId, PollersClusterTrigger } from "@maple/backend-platform/cluster-wake"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { bindEmailSender } from "@maple/backend-platform/email-sender"
import { CHAT_ANTICIPATED_ERROR_IDENTIFIERS } from "@maple/chat-platform/anticipated"
import { isAnticipatedAlertingFailure } from "@maple/backend-notifications/expected-failures"
import {
	dispatchPollersClusterTrigger,
	INTEGRATION_POLLER_CADENCE_MS,
	makePollersClusterLayers,
	POLLERS_CLUSTER_ENTITIES,
} from "./poller-cluster"
import { postMergeWorkflowLayer, type PostMergeWake } from "@maple/backend-pr-review/post-merge-workflow"
import * as AlchemyCloudflareCluster from "@effect/platform-cloudflare/AlchemyCloudflareCluster"
import { seedPostMerge } from "./post-merge-cluster"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { makeRandom } from "alchemy/Random"
import { Cause, Clock, Effect, Layer, Number as Num, Option, Ref } from "effect"
import { FetchHttpClient, HttpClient, HttpServerResponse } from "effect/http"
import { pollersConfiguredEnv } from "./resources/env.ts"
import { MAX_CONCURRENT_HOPS, POLLERS_CRONS, remainingDeadlineMs, scheduleFor } from "./schedule.ts"
import {
	authorizePollerTickRequest,
	dispatchPollerTick,
	POLLERS_HOP_SECRET,
	SELF_BINDING,
} from "./tick-dispatch.ts"

/**
 * Runtime env, imported type-only by `./scheduled.ts`. Config vars stay `unknown` since they are
 * read through the ConfigProvider (`workerEnvLayer`), never off `env`.
 */
export type PollersWorkerEnv = Record<string, unknown>

/** `__ALCHEMY_RUNTIME__` folds to `true` in the bundle, so the stack-side branch is tree-shaken. */
const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const { stage, region, domains, devEnv, db } = stack
	const env = yield* resolveWorkerEnv("pollers", pollersConfiguredEnv(stage, region, domains))
	return {
		main: import.meta.url,
		...mapleWorkerProps("pollers", stack),
		workersDev: false,
		build: mapleWorkerBuild({ pure: true }),
		// Ticks run in the fetch handler (`./tick-dispatch.ts`), which gets 30 s CPU by default.
		limits: { cpuMs: 300_000 },
		// `devEnv` last, so `.env.local` cannot override the inter-app URLs.
		env: {
			...mapleDbEnv(db, "pollers"),
			// Cron fires hop through it so their ticks run where placement applies.
			[SELF_BINDING]: Cloudflare.Workers.Self,
			// Minted once and kept in state; bound to this Worker alone.
			[POLLERS_HOP_SECRET]: yield* makeRandom("PollersHopSecret"),
			[POLLERS_CLUSTER_SECRET]:
				stack.clusterTriggerSecrets?.pollers ?? (yield* makeRandom("PollersClusterSecret")),
			...env,
			// The same AWS OIDC key as api's: alchemy registers a resource by id.
			...(yield* createMapleAwsOidcKey),
			...devEnv,
		},
	}
})

/**
 * Non-prod stages share live org data, so their crons and cluster wakes would poll real customer
 * integrations with stage-local credentials (duplicate digests, cursor races). Off unless overridden.
 */
const cronGateFor = (env: Record<string, unknown>) =>
	productionGateFor(env, ["MAPLE_POLLERS_ALLOW_NONPROD", "MAPLE_ALERTING_ALLOW_NONPROD"])

const cronsEnabled = (env: Record<string, unknown>) => Effect.map(cronGateFor(env), (gate) => gate.enabled)

/** A migration's import touches only the stage's own data, which a PR preview shares with nobody. */
const migrationsEnabled = (env: Record<string, unknown>) =>
	Effect.map(
		cronGateFor(env),
		(gate) => gate.enabled || Option.exists(gate.environment, (name) => /^pr-\d+$/.test(name)),
	)

const logWakeFailure = (wake: PostMergeWake, retrying: boolean, cause?: string) =>
	Effect.logWarning(
		retrying
			? "[PrReviewPostMerge] wake retry failed"
			: "[PrReviewPostMerge] wake failed, retrying in one minute",
	).pipe(Effect.annotateLogs({ reviewId: wake.reviewId, mode: wake.mode, cause }))

const telemetryOptions = {
	serviceName: "pollers",
	anticipatedErrorIdentifiers: CHAT_ANTICIPATED_ERROR_IDENTIFIERS,
	isAnticipatedError: isAnticipatedAlertingFailure,
}
// Workflow activities and entity handlers can outlive the Worker event that started them. Flush on exit.
const wakeTelemetry = eventTelemetry(telemetryOptions)

export default class Pollers extends Cloudflare.Worker<Pollers>()(
	"pollers",
	props,
	Effect.gen(function* () {
		// Lazy and recoverable: a rejected import retries on the next fire.
		const scheduled = yield* cachedRecoverable(Effect.promise(() => import("./scheduled")))
		// Shares alerting's background Hyperdrive pool on prd, never starving api's pool.
		yield* MapleDb
		// `send_email`, prd only; handed to each fire's graph as `EmailSender` (digests, overdue notices & migrations).
		const email = yield* bindEmailSender
		// History files of migrations: api stores them, the import reads and deletes them.
		const migrationUploads = yield* Cloudflare.R2.ReadWriteBucket(MigrationUploadsBucket)
		const loggedNonProdSkip = yield* Ref.make(false)
		const http = yield* HttpClient.HttpClient
		const isolateColo = yield* isolateColoCache(
			lookupColo().pipe(Effect.provideService(HttpClient.HttpClient, http)),
		)

		// Register all four cluster classes on every deploy with the region's storage jurisdiction.
		const environment = yield* Cloudflare.WorkerEnvironment
		const jurisdiction = yield* clusterJurisdictionFor(environment)

		const retryNextAt = (delayMs: number): Effect.Effect<{ readonly nextAtMs: number | null }> =>
			Clock.currentTimeMillis.pipe(Effect.map((now) => ({ nextAtMs: Num.sum(now, delayMs) })))

		const withEntityBoundary = <A, E>(
			spanName: string,
			attributes: Record<string, string>,
			disabledFallback: A,
			retryFallback: Effect.Effect<A>,
			effect: Effect.Effect<A, E>,
			enabled = cronsEnabled(environment),
		): Effect.Effect<A> =>
			Effect.gen(function* () {
				if (!(yield* enabled)) return disabledFallback
				return yield* effect
			}).pipe(
				Effect.timeout("4 minutes"),
				Effect.withSpan(spanName, { attributes }),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning(`[PollersCluster] ${spanName} failed`).pipe(
								Effect.annotateLogs({ ...attributes, cause: summarizeCause(cause) }),
								Effect.andThen(retryFallback),
							),
				),
				// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Durable Object entity boundary
				Effect.provide(wakeTelemetry),
				Effect.provideService(Cloudflare.WorkerEnvironment, environment),
			)

		const postMergeLayer = postMergeWorkflowLayer((wake, retrying) =>
			Effect.gen(function* () {
				if (!(yield* cronGateFor(environment)).enabled) return null
				if (wake.mode !== "active") return null
				const { runPostMergeWake } = yield* scheduled
				return yield* runPostMergeWake(environment, wake)
			}).pipe(
				Effect.timeout("2 minutes"),
				Effect.withSpan("pollers.post_merge_wake", {
					attributes: {
						"maple.pr_review.id": wake.reviewId,
						"maple.pr_review.driver": wake.mode,
					},
				}),
				Effect.tap((result) => (result === "retry" ? logWakeFailure(wake, retrying) : Effect.void)),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: logWakeFailure(wake, retrying, summarizeCause(cause)).pipe(
								Effect.as("retry" as const),
							),
				),
				// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Durable Object activity boundary
				Effect.provide(wakeTelemetry),
				Effect.provideService(Cloudflare.WorkerEnvironment, environment),
			),
		)

		const entitiesLayer = makePollersClusterLayers({
			searchConsole: (orgId, siteId, mode) =>
				withEntityBoundary(
					"pollers.cluster.search_console",
					{
						"maple.org_id": orgId,
						"maple.search_console.site_id": siteId,
						"maple.search_console.mode": mode,
					},
					{ nextAtMs: null },
					retryNextAt(Num.multiply(5, 60_000)),
					Effect.flatMap(scheduled, ({ runSearchConsoleWake }) =>
						runSearchConsoleWake(environment, orgId, siteId, mode),
					),
				),
			costSource: (orgId, sourceId) =>
				withEntityBoundary(
					"pollers.cluster.cost_sync",
					{ "maple.org_id": orgId, "maple.cost.source_id": sourceId },
					{ nextAtMs: null },
					retryNextAt(Num.multiply(5, 60_000)),
					Effect.flatMap(scheduled, ({ runCostSourceWake }) =>
						runCostSourceWake(environment, orgId, sourceId),
					),
				),
			integration: (target) =>
				withEntityBoundary(
					`pollers.cluster.${target.kind}`,
					{
						"maple.pollers.kind": target.kind,
						"maple.pollers.target_id": integrationPollerTargetId(target),
						"maple.org_id": target.orgId,
					},
					{ nextAtMs: null },
					retryNextAt(INTEGRATION_POLLER_CADENCE_MS[target.kind]),
					Effect.flatMap(scheduled, ({ runIntegrationWake }) =>
						runIntegrationWake(environment, target),
					),
				),
			migrationImport: (orgId, migrationId) =>
				withEntityBoundary(
					"pollers.cluster.migration_import",
					{ "maple.org_id": orgId, "maple.migration.id": migrationId },
					{ nextAtMs: null },
					retryNextAt(Num.multiply(5, 60_000)),
					Effect.flatMap(scheduled, ({ runMigrationImportWake }) =>
						runMigrationImportWake(environment, migrationUploads, email, orgId, migrationId),
					),
					migrationsEnabled(environment),
				),
		})

		// @effect-diagnostics-next-line experimentalApiUsage:off -- Cloudflare adapter pinned alongside Effect
		const cluster = yield* AlchemyCloudflareCluster.make({
			entities: [...POLLERS_CLUSTER_ENTITIES],
			jurisdiction,
			layer: Layer.mergeAll(postMergeLayer, entitiesLayer),
		})

		const runTick = (cron: string, lane: string, env: Record<string, unknown>, timeoutMs?: number) =>
			Effect.gen(function* () {
				const { runScheduled } = yield* scheduled
				if (lane === "cluster_reconcile" && (yield* cronGateFor(env)).enabled) {
					return yield* runScheduled(cron, lane, env, email, timeoutMs, ({ triggers, postMerge }) =>
						cluster.provide(
							Effect.gen(function* () {
								yield* seedPostMerge(postMerge)
								yield* Effect.forEach(triggers, dispatchPollersClusterTrigger, {
									concurrency: 4,
									discard: true,
								})
							}),
						),
					)
				}
				yield* runScheduled(cron, lane, env, email, timeoutMs)
			}).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.void
						: Effect.logError("Poller scheduled run failed", cause).pipe(
								Effect.annotateLogs({
									"maple.pollers.cron": cron,
									"maple.pollers.lane": lane,
								}),
							),
				),
			)

		const dispatchLane = (cron: string, lane: string, env: Record<string, unknown>, timeoutMs: number) =>
			dispatchPollerTick(cron, lane, env, timeoutMs).pipe(
				Effect.andThen(Effect.annotateCurrentSpan("maple.pollers.dispatch", "placed")),
				Effect.as(false),
				Effect.catchTags({
					"@maple/pollers/errors/PollerTickDispatchUnavailable": () =>
						Effect.annotateCurrentSpan("maple.pollers.dispatch", "inline").pipe(Effect.as(true)),
					"@maple/pollers/errors/PollerTickDispatchError": (error) =>
						Effect.logError("Placed poller tick failed", error).pipe(
							Effect.annotateLogs({ "maple.pollers.cron": cron, "maple.pollers.lane": lane }),
							Effect.andThen(Effect.annotateCurrentSpan("maple.pollers.dispatch", "failed")),
							Effect.as(false),
						),
				}),
				Effect.withSpan("pollers.lane", {
					attributes: { "maple.pollers.cron": cron, "maple.pollers.lane": lane },
				}),
			)

		const onFire = (controller: ScheduledController) =>
			Effect.gen(function* () {
				const env = yield* Cloudflare.WorkerEnvironment
				const gate = yield* cronGateFor(env)
				if (!gate.enabled) {
					if (!(yield* Ref.getAndSet(loggedNonProdSkip, true))) {
						yield* Effect.logInfo("Skipping poller crons on non-production stage").pipe(
							Effect.annotateLogs({
								"maple.environment": Option.getOrElse(gate.environment, () => "unset"),
								hint: "set MAPLE_POLLERS_ALLOW_NONPROD=1 to run them here",
							}),
						)
					}
					return
				}
				const schedule = scheduleFor(controller.cron)
				if (schedule === undefined) {
					return yield* Effect.logWarning("Skipping unknown poller cron schedule").pipe(
						Effect.annotateLogs({ cron: controller.cron }),
					)
				}
				const fireStartedAtMs = yield* Clock.currentTimeMillis
				const fireColo = yield* isolateColo
				const inline = yield* Effect.filter(
					schedule.lanes,
					(lane) =>
						Effect.gen(function* () {
							const nowMs = yield* Clock.currentTimeMillis
							const timeoutMs = remainingDeadlineMs(controller.cron, fireStartedAtMs, nowMs)
							if (timeoutMs <= 0) {
								yield* Effect.logWarning(
									"Poller fire deadline elapsed before lane dispatch; deferring to next fire",
								).pipe(
									Effect.annotateLogs({
										"maple.pollers.cron": controller.cron,
										"maple.pollers.lane": lane,
									}),
								)
								return false
							}
							return yield* dispatchLane(controller.cron, lane, env, timeoutMs).pipe(
								Effect.annotateSpans("maple.pollers.fire_colo", fireColo),
							)
						}),
					{ concurrency: MAX_CONCURRENT_HOPS },
				)
				yield* Effect.forEach(
					inline,
					(lane) =>
						Effect.gen(function* () {
							const nowMs = yield* Clock.currentTimeMillis
							const timeoutMs = remainingDeadlineMs(controller.cron, fireStartedAtMs, nowMs)
							if (timeoutMs <= 0) {
								yield* Effect.logWarning(
									"Poller fire deadline elapsed before inline lane start; deferring to next fire",
								).pipe(
									Effect.annotateLogs({
										"maple.pollers.cron": controller.cron,
										"maple.pollers.lane": lane,
										"maple.pollers.dispatch": "inline",
									}),
								)
								return
							}
							yield* runTick(controller.cron, lane, env, timeoutMs).pipe(
								Effect.annotateSpans({
									"maple.pollers.dispatch": "inline",
									"maple.colo": fireColo,
								}),
							)
						}),
					{ discard: true },
				)
			})

		// Reached only through private Service Bindings (`SELF_BINDING` / `POLLERS_WORKER`).
		const fetch = Effect.gen(function* () {
			const request = yield* Cloudflare.Request
			const env = yield* Cloudflare.WorkerEnvironment
			if (new URL(request.url).pathname === CLUSTER_TRIGGER_PATH) {
				return yield* handleClusterTriggerRequest({
					request,
					env,
					secretName: POLLERS_CLUSTER_SECRET,
					schema: PollersClusterTrigger,
					enabled: ({ _tag }) =>
						_tag === "MigrationImport" ? migrationsEnabled(env) : cronsEnabled(env),
					onTrigger: (trigger) =>
						cluster.provide(dispatchPollersClusterTrigger(trigger)).pipe(
							Effect.withSpan("pollers.cluster.trigger", {
								attributes: { "maple.cluster.trigger_tag": trigger._tag },
							}),
						),
				})
			}
			const tick = yield* authorizePollerTickRequest(request, env)
			const colo = yield* isolateColo
			yield* runTick(tick.cron, tick.lane, env, tick.timeoutMs).pipe(
				Effect.annotateSpans({
					"maple.pollers.dispatch": "placed",
					"maple.pollers.lane": tick.lane,
					"maple.colo": colo,
				}),
			)
			return HttpServerResponse.empty({ status: 204 })
		}).pipe(
			Effect.catchTags({
				"@maple/pollers/errors/PollerTickRequestRefused": ({ status }) =>
					Effect.succeed(HttpServerResponse.empty({ status })),
				"@maple/infra/ClusterTriggerRefused": ({ status }) =>
					Effect.succeed(HttpServerResponse.empty({ status })),
			}),
		)

		yield* Effect.forEach(POLLERS_CRONS, (cron) => Cloudflare.Workers.cron(cron, onFire), {
			discard: true,
		})

		return { fetch }
	}).pipe(
		Effect.provide([
			Cloudflare.Hyperdrive.ConnectBinding,
			Cloudflare.R2.ReadWriteBucketBinding,
			Cloudflare.Email.SendBinding,
			Cloudflare.Workers.CronEventSourceLive,
			FetchHttpClient.layer,
			WorkerTelemetry(telemetryOptions),
		]),
	),
) {}
