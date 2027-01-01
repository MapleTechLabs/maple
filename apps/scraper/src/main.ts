#!/usr/bin/env bun
/**
 * The Maple scraper: polls the Maple API for enabled scrape targets and uptime
 * monitors. Scrape targets run one loop per target at its interval (5-300s),
 * fetch exposition text with SSRF protection and send it to ingest as OTLP.
 * Uptime monitors run one HTTP, TCP or DNS check per interval, export a span per
 * check into the org's traces, and report each outcome to the API. `/health`
 * answers 503 once either list has gone stale.
 */
import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http"
import { ApiClient } from "./ApiClient"
import { ScraperEnv } from "./Env"
import { OtlpIngest } from "./OtlpIngest"
import { probesLayer } from "./Probes"
import { ResultReporter, UptimeReporter } from "./ResultReporter"
import { ScrapeScheduler } from "./ScrapeScheduler"
import { Scraper } from "./Scraper"
import { TargetFetcher } from "./TargetFetcher"
import { TargetRegistry } from "./TargetRegistry"
import * as TimedHttpClient from "./TimedHttpClient"
import { telemetryLayer } from "./Telemetry"
import { UptimeDnsProbe } from "./UptimeDnsProbe"
import { UptimeHttpProbe } from "./UptimeHttpProbe"
import { UptimeMultiStepProbe } from "./UptimeMultiStepProbe"
import { UptimeProber } from "./UptimeProber"
import { UptimeRegistry } from "./UptimeRegistry"
import { UptimeScheduler } from "./UptimeScheduler"
import { UptimeSpanExporter } from "./UptimeSpanExporter"
import { UptimeTcpProbe } from "./UptimeTcpProbe"

const TelemetryLive = telemetryLayer()

const ScrapeLive = ScrapeScheduler.layer.pipe(
	Layer.provide(Layer.mergeAll(TargetRegistry.layer, ResultReporter.layer, Scraper.layer)),
	Layer.provide(Layer.mergeAll(OtlpIngest.layer, TargetFetcher.layer)),
)

const HttpProbeLive = UptimeHttpProbe.layer.pipe(Layer.provide(TimedHttpClient.layer))

const UptimeLive = UptimeScheduler.layer.pipe(
	Layer.provide(Layer.mergeAll(UptimeRegistry.layer, UptimeReporter.layer, UptimeProber.layer)),
	Layer.provide(
		Layer.mergeAll(
			// HTTP checks dial through node:https so each phase is timed; the rest stays on fetch.
			// Multi-step checks send each step through the same HTTP probe.
			UptimeMultiStepProbe.layer.pipe(Layer.provideMerge(HttpProbeLive)),
			UptimeTcpProbe.layer,
			UptimeDnsProbe.layer,
			UptimeSpanExporter.layer,
		),
	),
)

const SchedulerLive = Layer.mergeAll(ScrapeLive, UptimeLive).pipe(
	Layer.provide(ApiClient.layer),
	Layer.provideMerge(ScraperEnv.layer),
	Layer.provide(FetchHttpClient.layer),
)

const HealthRoutes = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const scrapes = yield* ScrapeScheduler
		const uptime = yield* UptimeScheduler
		yield* router.add(
			"GET",
			"/health",
			Effect.gen(function* () {
				const scrapeStats = yield* scrapes.stats
				const uptimeStats = yield* uptime.stats
				const status = scrapeStats.status === "ok" && uptimeStats.status === "ok" ? "ok" : "degraded"
				return yield* HttpServerResponse.json(
					{ ...scrapeStats, status, uptime: uptimeStats },
					{ status: status === "ok" ? 200 : 503 },
				)
			}),
		)
	}),
)

const HealthServer = HttpRouter.serve(HealthRoutes, { disableLogger: true }).pipe(
	Layer.provide(
		Layer.unwrap(
			Effect.gen(function* () {
				const env = yield* ScraperEnv
				return BunHttpServer.layer({ port: env.PORT, hostname: "0.0.0.0" })
			}),
		),
	),
)

const MainLive = Layer.merge(HealthServer, probesLayer).pipe(Layer.provideMerge(SchedulerLive))

const program = Effect.gen(function* () {
	const scrapes = yield* ScrapeScheduler
	const uptime = yield* UptimeScheduler
	yield* Effect.logInfo("Maple scraper starting")
	// Both run forever; a defect in either ends the process instead of hiding behind the other.
	return yield* Effect.all([scrapes.run, uptime.run], { concurrency: 2, discard: true })
})

// Telemetry intentionally owns the outer scope so its exporter flushes after MainLive closes.
/* oxlint-disable effecttsgo/strict-effect-provide */
// @effect-diagnostics-next-line multipleEffectProvide:off
program.pipe(Effect.provide(MainLive), Effect.provide(TelemetryLive), BunRuntime.runMain)
/* oxlint-enable effecttsgo/strict-effect-provide */
