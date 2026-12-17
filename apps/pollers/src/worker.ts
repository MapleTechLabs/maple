/**
 * The pollers Worker (alchemy single-module form): runs third-party integration pollers,
 * cloud-security/cost syncs, digests and maintenance sweeps off `apps/alerting`. Ticks live in
 * `./scheduled`, imported on the first fire to keep the backend graph off startup.
 */
import {
	createMapleAwsOidcKey,
	MapleDb,
	mapleDbEnv,
	MapleRegion,
	MapleStack,
	mapleWorkerProps,
	REGION_INFRA,
} from "@maple/infra/cloudflare"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { WORKER_PURE_OPTIONS, WORKER_SOURCE_MAP_OUTPUT } from "@maple/infra/worker-build"
import { isolateColoCache, lookupColo } from "@maple/infra/worker-colo"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import { eventTelemetry, WorkerTelemetry } from "@maple/infra/worker-telemetry"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { bindEmailSender } from "@maple/backend/platform/email-sender"
import { CHAT_ANTICIPATED_ERROR_IDENTIFIERS } from "@maple/chat-platform/anticipated"
import { isAnticipatedAlertingFailure } from "@maple/backend/services/alerts/expected-failures"
import {
	postMergeWorkflowLayer,
	type PostMergeWake,
} from "@maple/backend/services/pr-review/post-merge-workflow"
import * as AlchemyCloudflareCluster from "@effect/platform-cloudflare/AlchemyCloudflareCluster"
import { matchesRollout, rolloutFor, seedPostMerge } from "./post-merge-cluster"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { makeRandom } from "alchemy/Random"
import { Cause, Clock, Config, ConfigProvider, Effect, Option, Ref } from "effect"
import { FetchHttpClient, HttpClient, HttpServerResponse } from "effect/http"
import { pollersConfiguredEnv, preserveEmptyRolloutOverrides } from "./resources/env.ts"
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
	const env = yield* resolveWorkerEnv("pollers", pollersConfiguredEnv(stage, region, domains)).pipe(
		Effect.updateService(ConfigProvider.ConfigProvider, preserveEmptyRolloutOverrides),
	)
	return {
		main: import.meta.url,
		...mapleWorkerProps("pollers", stack),
		workersDev: false,
		build: { pure: WORKER_PURE_OPTIONS, output: WORKER_SOURCE_MAP_OUTPUT },
		// Ticks run in the fetch handler (`./tick-dispatch.ts`), which gets 30 s CPU by default.
		limits: { cpuMs: 300_000 },
		// `devEnv` last, so `.env.local` cannot override the inter-app URLs.
		env: {
			...mapleDbEnv(db, "pollers"),
			// Cron fires hop through it so their ticks run where placement applies.
			[SELF_BINDING]: Cloudflare.Workers.Self,
			// Minted once and kept in state; bound to this Worker alone.
			[POLLERS_HOP_SECRET]: yield* makeRandom("PollersHopSecret"),
			...env,
			// The same AWS OIDC key as api's: alchemy registers a resource by id.
			...(yield* createMapleAwsOidcKey),
			...devEnv,
		},
	}
})

/**
 * Non-prod stages share live org data, so their crons would poll real customer integrations
 * with stage-local credentials (duplicate digests, cursor races). Off unless overridden.
 */
const CronGate = Config.all({
	environment: Config.option(Config.String("MAPLE_ENVIRONMENT")),
	allowPollersNonProd: Config.option(Config.String("MAPLE_POLLERS_ALLOW_NONPROD")),
	allowAlertingNonProd: Config.option(Config.String("MAPLE_ALERTING_ALLOW_NONPROD")),
})

const isTruthyFlag = (value: Option.Option<string>) =>
	Option.contains(value, "1") || Option.contains(value, "true")

const cronGateFor = (env: Record<string, unknown>) =>
	CronGate.pipe(
		Effect.map(({ environment, allowPollersNonProd, allowAlertingNonProd }) => ({
			environment,
			enabled:
				Option.contains(environment, "production") ||
				isTruthyFlag(allowPollersNonProd) ||
				isTruthyFlag(allowAlertingNonProd),
		})),
		Effect.orElseSucceed(() => ({ environment: Option.none<string>(), enabled: false })),
		// The fire's env is the boundary this config belongs to.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(workerEnvLayer(env)),
	)

const logWakeFailure = (wake: PostMergeWake, retrying: boolean, cause?: string) =>
	Effect.logWarning(
		retrying
			? "[PrReviewPostMerge] wake retry failed, leaving review to cron"
			: "[PrReviewPostMerge] wake failed, retrying in one minute",
	).pipe(Effect.annotateLogs({ reviewId: wake.reviewId, mode: wake.mode, cause }))

const telemetryOptions = {
	serviceName: "pollers",
	anticipatedErrorIdentifiers: CHAT_ANTICIPATED_ERROR_IDENTIFIERS,
	isAnticipatedError: isAnticipatedAlertingFailure,
}
// Workflow activities can outlive the Worker event that started them. Flush at activity exit.
const wakeTelemetry = eventTelemetry(telemetryOptions)

export default class Pollers extends Cloudflare.Worker<Pollers>()(
	"pollers",
	props,
	Effect.gen(function* () {
		// Lazy and recoverable: a rejected import retries on the next fire.
		const scheduled = yield* cachedRecoverable(Effect.promise(() => import("./scheduled")))
		// Shares alerting's background Hyperdrive pool on prd, never starving api's pool.
		yield* MapleDb
		// `send_email`, prd only; handed to each fire's graph as `EmailSender` (digests & overdue notices).
		const email = yield* bindEmailSender
		const loggedNonProdSkip = yield* Ref.make(false)
		const http = yield* HttpClient.HttpClient
		const isolateColo = yield* isolateColoCache(
			lookupColo().pipe(Effect.provideService(HttpClient.HttpClient, http)),
		)

		// Register all four classes even when scheduling is off. Removing a class on
		// rollback would destroy its namespace. Never read deployment config at plan time.
		const environment = yield* Cloudflare.WorkerEnvironment
		const jurisdiction = globalThis.__ALCHEMY_RUNTIME__
			? yield* Config.schema(MapleRegion, "MAPLE_REGION").pipe(
					Effect.map((region) => REGION_INFRA[region].storageJurisdiction),
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Worker config boundary
					Effect.provide(workerEnvLayer(environment)),
					// oxlint-disable-next-line maple/no-effect-or-die -- invalid region must never create unrestricted objects
					Effect.orDie,
				)
			: undefined
		// @effect-diagnostics-next-line experimentalApiUsage:off -- Cloudflare adapter pinned alongside Effect
		const cluster = yield* AlchemyCloudflareCluster.make({
			entities: [],
			jurisdiction,
			layer: postMergeWorkflowLayer((wake, retrying) =>
				Effect.gen(function* () {
					if (!(yield* cronGateFor(environment)).enabled) return null
					const rollout = yield* rolloutFor(environment)
					if (!matchesRollout(rollout, wake)) return null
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
					Effect.tap((result) =>
						result === "retry" ? logWakeFailure(wake, retrying) : Effect.void,
					),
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
			),
		})

		const runTick = (cron: string, lane: string, env: Record<string, unknown>, timeoutMs?: number) =>
			Effect.gen(function* () {
				const { runScheduled } = yield* scheduled
				if (lane === "pr_review_post_merge" && (yield* cronGateFor(env)).enabled) {
					const rollout = yield* rolloutFor(env)
					if (Option.isSome(rollout)) {
						return yield* runScheduled(cron, lane, env, email, timeoutMs, (service) =>
							cluster.provide(seedPostMerge(rollout.value, service)),
						)
					}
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

		// One placed invocation per lane, so a stalled integration cannot hold up unrelated pollers.
		// Answers whether the lane still has to run inline.
		const dispatchLane = (cron: string, lane: string, env: Record<string, unknown>, timeoutMs: number) =>
			dispatchPollerTick(cron, lane, env, timeoutMs).pipe(
				Effect.andThen(Effect.annotateCurrentSpan("maple.pollers.dispatch", "placed")),
				Effect.as(false),
				Effect.catchTags({
					"@maple/pollers/errors/PollerTickDispatchUnavailable": () =>
						Effect.annotateCurrentSpan("maple.pollers.dispatch", "inline").pipe(Effect.as(true)),
					// A failed hop is not retried inline: the placed handler may have run part of the lane.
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
				// Bounded at 6 simultaneous outbound connections so `*/5` runs all integration pollers
				// without exceeding the Workers connection limit or needing a `2-59/5` stagger cron.
				// Every lane shares the fire's wall-clock deadline so queued lanes never cross into the next fire.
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

		// Reached only through `SELF_BINDING`: the Worker has no route and no workers.dev URL.
		const fetch = Effect.gen(function* () {
			const request = yield* Cloudflare.Request
			const env = yield* Cloudflare.WorkerEnvironment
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
			Effect.catchTag("@maple/pollers/errors/PollerTickRequestRefused", ({ status }) =>
				Effect.succeed(HttpServerResponse.empty({ status })),
			),
		)

		yield* Effect.forEach(POLLERS_CRONS, (cron) => Cloudflare.Workers.cron(cron, onFire), {
			discard: true,
		})

		return { fetch }
	}).pipe(
		Effect.provide([
			Cloudflare.Hyperdrive.ConnectBinding,
			Cloudflare.Email.SendBinding,
			Cloudflare.Workers.CronEventSourceLive,
			FetchHttpClient.layer,
			WorkerTelemetry(telemetryOptions),
		]),
	),
) {}
