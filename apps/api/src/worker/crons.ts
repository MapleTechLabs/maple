/**
 * The api Worker's schedules. Dispatched by `Cloudflare.Workers.cron`:
 *   every 12h — VCS sync backstop, enqueues a refresh per installation
 *   every 15m — reads the pushes GitHub rulesets refused into the audit log
 *   hourly    — scrape_target_checks retention (was inline on the
 *               scrape-results write path; a busy target writes ~75k
 *               rows/day, so the 10k cap binds within hours), PlanetScale
 *               event retention, replaced dependency scans, source maps
 *               unused for 90 days, and storage billing (its first hours of each UTC day)
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import type { ApiPortsLayer } from "./bindings"
import { runEvent, settleFire } from "./events"
import { vcsSyncModule } from "./modules"

const VCS_SYNC_CRON = "0 */12 * * *"
const SCRAPE_RETENTION_CRON = "0 * * * *"
const RULE_SUITE_SCAN_CRON = "*/15 * * * *"

/** Attaches the schedules at plan time and their listeners at runtime. Needs `CronEventSourceLive`. */
export const registerCrons = (ports: ApiPortsLayer) =>
	Effect.gen(function* () {
		yield* Cloudflare.Workers.cron(VCS_SYNC_CRON, () =>
			Effect.flatMap(vcsSyncModule, ({ VcsScheduledLive, runScheduledSync, vcsSyncTelemetry }) =>
				runEvent(
					runScheduledSync,
					VcsScheduledLive.pipe(Layer.provideMerge(vcsSyncTelemetry), Layer.provideMerge(ports)),
				),
			).pipe(settleFire(VCS_SYNC_CRON)),
		)
		yield* Cloudflare.Workers.cron(RULE_SUITE_SCAN_CRON, () =>
			Effect.flatMap(vcsSyncModule, ({ VcsScheduledLive, runRuleSuiteScan, vcsSyncTelemetry }) =>
				runEvent(
					runRuleSuiteScan,
					VcsScheduledLive.pipe(Layer.provideMerge(vcsSyncTelemetry), Layer.provideMerge(ports)),
				),
			).pipe(settleFire(RULE_SUITE_SCAN_CRON)),
		)
		yield* Cloudflare.Workers.cron(SCRAPE_RETENTION_CRON, () =>
			Effect.gen(function* () {
				const [
					{ vcsSyncTelemetry },
					{ IntegrationRetention, runIntegrationRetention },
					{ runSourceMapRetention },
					{ runStorageMetering },
					{ runDependencyScanRetention },
					{ DependencyScanStore },
				] = yield* Effect.all([
					vcsSyncModule,
					Effect.promise(() => import("@maple/backend-integrations/IntegrationRetention")),
					Effect.promise(() => import("@maple/backend-errors/sourcemaps/SourceMapService")),
					Effect.promise(() => import("@maple/backend-core/billing/storage-metering")),
					Effect.promise(
						() => import("@maple/backend-security/dependency-scan/dependency-scan-retention"),
					),
					Effect.promise(
						() => import("@maple/backend-security/dependency-scan/DependencyScanStore"),
					),
				])
				// The sweeps ride this one cron, sequentially: they share the tick's
				// one Postgres socket, so running them concurrently would only queue. A failed
				// sweep does not skip the next.
				// The jobs talk to Postgres, and the source map sweep to its bucket from `ports`.
				return yield* runEvent(
					Effect.all(
						[
							runIntegrationRetention,
							runDependencyScanRetention,
							runSourceMapRetention,
							runStorageMetering,
						],
						{ mode: "result", discard: true },
					),
					Layer.merge(IntegrationRetention.layer, DependencyScanStore.layer).pipe(
						Layer.provideMerge(DatabasePgLive),
						Layer.provideMerge(vcsSyncTelemetry),
						Layer.provideMerge(ports),
						// Storage metering tracks to Autumn.
						Layer.provideMerge(FetchHttpClient.layer),
					),
				)
			}).pipe(settleFire(SCRAPE_RETENTION_CRON)),
		)
	})
