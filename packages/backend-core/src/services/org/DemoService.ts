import { DemoSeedError, DemoSeedResponse, type TenantContext } from "@maple/domain/http"
import { Number as Num, Array as Arr, Context, Effect, Layer, Random } from "effect"
import { Env } from "@maple/backend-platform/Env"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { generateDemoRows } from "./demo/fixtures"
import { generateDemoProductRows } from "./demo/product"
import { generateDemoUserRows } from "./demo/user"

const DEMO_HOURS_DEFAULT = 6
const DEMO_RATE_PER_HOUR = 250
const DEMO_VISITORS_PER_HOUR = 40
// Rows per warehouse append. Keeps each NDJSON POST body modest (~1.5k rows
// total for the 6h default) without fanning out into many tiny requests.
const INGEST_CHUNK = 500

/**
 * Demo rows skip the ingest gateway and its metering, so only local stacks and
 * PR previews (whose smoke test seeds through this) may write them.
 */
export const demoSeedAllowed = (environment: string): boolean =>
	environment === "development" || /^pr-\d+$/.test(environment)

export interface DemoServiceApi {
	readonly seed: (tenant: TenantContext, hours?: number) => Effect.Effect<DemoSeedResponse, DemoSeedError>
}

export class DemoService extends Context.Service<DemoService, DemoServiceApi>()(
	"@maple/backend/services/DemoService",
	{
		make: Effect.gen(function* () {
			const warehouse = yield* WarehouseQueryService
			const env = yield* Env

			const seed = Effect.fn("DemoService.seed")(function* (
				tenant: TenantContext,
				hours: number = DEMO_HOURS_DEFAULT,
			) {
				if (!demoSeedAllowed(env.MAPLE_ENVIRONMENT)) {
					return new DemoSeedResponse({
						seeded: false,
						skippedReason: "Demo data is only available on local and preview stacks",
						spansSent: 0,
						logsSent: 0,
						metricsSent: 0,
					})
				}
				const safeHours = Num.ReducerMax.combine(1, Num.ReducerMin.combine(24, Math.floor(hours)))
				const random = yield* Random.Random
				const {
					traceRows,
					logRows,
					metricGaugeRows,
					metricSumRows,
					metricHistogramRows,
					metricExponentialHistogramRows,
				} = generateDemoRows({
					orgId: tenant.orgId,
					hours: safeHours,
					ratePerHour: DEMO_RATE_PER_HOUR,
					random: () => random.nextDoubleUnsafe(),
				})

				// One user with enough requests, logs and events to fill every table of the user page.
				const userRows = generateDemoUserRows({ orgId: tenant.orgId, hours: safeHours })

				const ingestAll = (
					datasource:
						| "traces"
						| "logs"
						| "metrics_gauge"
						| "metrics_sum"
						| "metrics_histogram"
						| "metrics_exponential_histogram"
						| "session_replays"
						| "product_events",
					rows: ReadonlyArray<unknown>,
				) =>
					Effect.forEach(
						Arr.chunksOf(rows, INGEST_CHUNK),
						(batch) =>
							warehouse
								.ingest(tenant, datasource, batch)
								.pipe(
									Effect.mapError((error) => new DemoSeedError({ message: error.message })),
								),
						{ concurrency: 1, discard: true },
					)

				// Write straight to the warehouse datasources, bypassing the
				// billing-enforced ingest gateway (which 402s brand-new orgs that have
				// no active subscription — the whole point of demo data is to work
				// before the user has picked a plan). Also deliberately NOT metered to
				// Autumn: these are Maple-injected samples, not billable customer
				// telemetry.
				yield* ingestAll("traces", [...traceRows, ...userRows.traceRows])
				yield* ingestAll("logs", [...logRows, ...userRows.logRows])
				// Runtime metrics so metric-based dashboard templates (Node.js
				// Runtime, Metric Overview) have data to show.
				yield* ingestAll("metrics_gauge", metricGaugeRows)
				yield* ingestAll("metrics_sum", metricSumRows)
				// Request durations as a histogram, so percentiles have something to read.
				yield* ingestAll("metrics_histogram", metricHistogramRows)
				// Query durations as an exponential histogram, the other bucket layout an SDK exports.
				yield* ingestAll("metrics_exponential_histogram", metricExponentialHistogramRows)
				// Browser sessions and their product events, so Web and Product analytics have data.
				const { sessionRows, eventRows } = generateDemoProductRows({
					orgId: tenant.orgId,
					hours: safeHours,
					visitorsPerHour: DEMO_VISITORS_PER_HOUR,
					random: () => random.nextDoubleUnsafe(),
				})
				yield* ingestAll("session_replays", [...sessionRows, ...userRows.sessionRows])
				yield* ingestAll("product_events", [...eventRows, ...userRows.eventRows])

				return new DemoSeedResponse({
					seeded: true,
					skippedReason: null,
					spansSent: Num.sum(traceRows.length, userRows.traceRows.length),
					logsSent: Num.sum(logRows.length, userRows.logRows.length),
					metricsSent: Num.sum(
						Num.sum(
							Num.sum(metricGaugeRows.length, metricSumRows.length),
							metricHistogramRows.length,
						),
						metricExponentialHistogramRows.length,
					),
				})
			})

			return { seed } satisfies DemoServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WarehouseQueryService.layer))
}
