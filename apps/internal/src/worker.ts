/**
 * The internal dashboard Worker (internal.maple.dev, US prd only): an hourly collector fire and
 * server-rendered pages, both behind Cloudflare Access. Every request is checked against the
 * Access JWT before routing; there is no other way in, on any stage.
 */
import { MapleStack, mapleWorkerProps } from "@maple/infra/cloudflare"
import { resolveDerived, resolveWorkerEnv } from "@maple/infra/secret-guard"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { WORKER_PURE_OPTIONS } from "@maple/infra/worker-build"
import { WorkerTelemetry } from "@maple/infra/worker-telemetry"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Array as Arr, Cause, Config, ConfigProvider, Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { makeJwksCache } from "./access/index.ts"
import { handleRequest } from "./handler.ts"
import { internalAccessApplication } from "./resources/access.ts"
import { InternalDatabase } from "./resources/database.ts"
import {
	ACCESS_AUD_ENV,
	INTERNAL_D1_BINDING,
	INTERNAL_PG_BINDING,
	internalConfiguredEnv,
	internalReadJwtInputs,
	signInternalReadJwt,
} from "./resources/env.ts"
import { TINYBIRD_READ_JWT_ENV } from "./resources/tinybird-scopes.ts"
import { isProduction, readCollectorEnv } from "./runtime-env.ts"

export const INTERNAL_CRON = "0 * * * *"

const deployError = (message: string) =>
	Effect.fail(new Config.ConfigError(new ConfigProvider.SourceError({ message })))

const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const { stage, region, domains, db } = stack
	// Never deployed without its Access application or its read-only database login.
	const domain = domains.internal
	if (domain === undefined)
		return yield* deployError("internal deploys only where it has a domain (US prd)")
	if (db?.internal === undefined)
		return yield* deployError("internal needs its read-only Hyperdrive config")
	const env = yield* resolveWorkerEnv("internal", internalConfiguredEnv(stage, region))
	const readJwt = yield* resolveDerived("internal", internalReadJwtInputs, signInternalReadJwt)
	const database = yield* InternalDatabase
	const access = yield* internalAccessApplication(domain)
	return {
		main: import.meta.url,
		...mapleWorkerProps("internal", stack),
		domain,
		workersDev: false,
		access,
		build: { pure: WORKER_PURE_OPTIONS },
		env: {
			...env,
			MAPLE_DB_BRANCH: db.branch,
			[TINYBIRD_READ_JWT_ENV]: readJwt.value,
			[ACCESS_AUD_ENV]: access.aud,
			[INTERNAL_D1_BINDING]: database,
			[INTERNAL_PG_BINDING]: db.internal,
		},
	}
})

const telemetryOptions = { serviceName: "maple-internal" }

/** A fire whose run recorded errors: it still finished, but its span reports the failure. */
class CollectorFireFailed extends Schema.TaggedError<CollectorFireFailed>()(
	"@maple/internal/CollectorFireFailed",
	{ errors: Schema.Number, first: Schema.String },
) {}

export default class Internal extends Cloudflare.Worker<Internal>()(
	"internal",
	props,
	Effect.gen(function* () {
		// The collector pulls in the Postgres driver; loaded on first use, not at plan time.
		const collector = yield* cachedRecoverable(Effect.promise(() => import("./collector/index.ts")))
		const jwks = yield* makeJwksCache
		const httpClient = yield* HttpClient.HttpClient

		/** One collector fire: production only, failures logged, never thrown at the runtime. */
		const collect = (source: "cron" | "admin") =>
			Effect.gen(function* () {
				const env: Record<string, unknown> = yield* Cloudflare.WorkerEnvironment
				if (!(yield* isProduction(env)))
					return yield* Effect.annotateCurrentSpan(
						"maple.internal.collect.skipped",
						"not production",
					)
				const resolved = yield* Effect.result(readCollectorEnv(env))
				if (resolved._tag === "Failure") {
					return yield* resolved.failure
				}
				const { db, pg, config } = resolved.success
				const { runCollector, pgReaderLayer, ADMIN_TUNING } = yield* collector
				const outcome = yield* runCollector(
					db,
					config,
					source === "admin" ? ADMIN_TUNING : undefined,
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the fire's own connection, from this fire's env
					Effect.provide(pgReaderLayer(pg.connectionString, pg.attributes)),
				)
				// The run is recorded either way; failing here marks the fire's span as an error.
				if (Arr.isReadonlyArrayNonEmpty(outcome.errors)) {
					return yield* new CollectorFireFailed({
						errors: outcome.errors.length,
						first: outcome.errors[0],
					})
				}
			}).pipe(
				Effect.provideService(HttpClient.HttpClient, httpClient),
				Effect.withSpan("internal.collect", {
					kind: "consumer",
					attributes: { "maple.internal.collect.source": source },
				}),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.void
						: Effect.logError("Internal collector fire failed").pipe(
								Effect.annotateLogs({ "error.message": summarizeCause(cause) }),
							),
				),
			)

		yield* Cloudflare.Workers.cron(INTERNAL_CRON, () => collect("cron"))

		const handle = handleRequest({ jwks, startCollect: Cloudflare.waitUntil(collect("admin")) })

		const fetch = Effect.gen(function* () {
			const request = yield* Cloudflare.Request
			const env: Record<string, unknown> = yield* Cloudflare.WorkerEnvironment
			return yield* handle(request, env)
		}).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))

		return { fetch }
	}).pipe(
		Effect.provide([
			Cloudflare.Workers.CronEventSourceLive,
			FetchHttpClient.layer,
			WorkerTelemetry(telemetryOptions),
		]),
	),
) {}
