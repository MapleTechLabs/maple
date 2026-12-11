import { Clock, DateTime, Effect, Schema, Array as Arr, String as Str } from "effect"
import { ServiceDeploymentsOutput } from "@maple/domain/mcp-outputs"
import { CH, parseWarehouseDateTime } from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_DISCOVERY_MAX_HOURS } from "../lib/time"
import { formatDurationFromMs, formatNumber, formatPercent, formatPointsDelta } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "service_deployments"
const WINDOW = P.timeWindow({ defaultHours: 7 * 24, maxHours: MCP_DISCOVERY_MAX_HOURS })

/** Windows up to this long read minutely buckets throughout, so `lastSeen` is minute-exact. */
const MINUTE_PRECISION_MAX_MS = 7 * 24 * 3_600_000
/** The minutely tier keeps 90 days; a window starting earlier needs the hourly tier. */
const MINUTELY_RETENTION_MS = 89 * 24 * 3_600_000

type Version = (typeof ServiceDeploymentsOutput.Type)["versions"][number]

const shortSha = (sha: string) => (sha.length > 12 ? Str.slice(0, 12)(sha) : sha)

const groupKey = (v: { readonly service: string; readonly environment: string }) =>
	`${v.service}\u0000${v.environment}`

/** Newest version against the one before it, per service and environment. */
const comparisons = (versions: ReadonlyArray<Version>) => {
	const groups = new Map<string, Array<Version>>()
	for (const v of versions) {
		const key = groupKey(v)
		groups.set(key, [...(groups.get(key) ?? []), v])
	}
	return Arr.flatMap([...groups.values()], (group) => {
		const [current, previous] = [...group].sort((a, b) => Str.localeCompare(a.firstSeen)(b.firstSeen))
		return current !== undefined && previous !== undefined ? [{ current, previous }] : []
	})
}

export function registerServiceDeploymentsTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Service Deployments",
		description:
			"Which versions (commit SHAs from the `vcs.ref.head.revision` resource attribute) each service ran in the window: first and last seen, traffic, error rate and p50/p95 per version, and which are still live. Verifies a rollout and compares a new version against the previous one in one call. Read from rollups, so 30-day windows are cheap. Keeps the 20 most recently serving versions per service and environment. Services that report no revision are not listed.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			environment: P.environment(),
			limit: P.limit({ default: 100, max: CH.RELEASES_LIST_CAP, noun: "service versions" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Checking deployed versions", "Comparing releases"],
		handler: Effect.fn("McpTool.serviceDeployments")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			const startMs = parseWarehouseDateTime(st)
			const nowMs = yield* Clock.currentTimeMillis
			const minutePrecision =
				parseWarehouseDateTime(et) - startMs <= MINUTE_PRECISION_MAX_MS &&
				startMs >= nowMs - MINUTELY_RETENTION_MS
			const lastSeenPrecision: "minute" | "hour" = minutePrecision ? "minute" : "hour"
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.minute_precision": minutePrecision,
			})

			const rows = yield* withTenantExecutor(
				Effect.gen(function* () {
					const executor = yield* WarehouseExecutor
					const compiled = CH.compile(
						CH.serviceDeploymentsQuery({
							...(params.service === undefined ? undefined : { serviceName: params.service }),
							...(params.environment === undefined
								? undefined
								: { environments: [params.environment] }),
							minutePrecision,
							limit: params.limit,
						}),
						{ orgId: executor.orgId, startTime: st, endTime: et },
						{ rowSchema: CH.serviceDeploymentsRowSchema },
					)
					return yield* executor.compiledQuery(compiled, {
						profile: "aggregation",
						context: "serviceDeployments",
					})
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)

			const perGroup = new Map<string, number>()
			const newest = new Map<string, number>()
			for (const row of rows) {
				const key = groupKey({ service: row.serviceName, environment: row.environment })
				perGroup.set(key, (perGroup.get(key) ?? 0) + 1)
				const seen = newest.get(key)
				const lastSeenMs = DateTime.toEpochMillis(row.lastSeen)
				if (seen === undefined || lastSeenMs > seen) newest.set(key, lastSeenMs)
			}
			const versions = Arr.map(rows, (row) => ({
				service: row.serviceName,
				environment: row.environment,
				commitSha: row.commitSha,
				firstSeen: DateTime.formatIso(row.firstSeen),
				lastSeen: DateTime.formatIso(row.lastSeen),
				spanCount: row.spanCount,
				errorCount: row.errorCount,
				errorRate: row.spanCount > 0 ? row.errorCount / row.spanCount : 0,
				p50Ms: row.p50LatencyMs,
				p95Ms: row.p95LatencyMs,
				live:
					newest.get(groupKey({ service: row.serviceName, environment: row.environment })) ===
					DateTime.toEpochMillis(row.lastSeen),
			}))

			return {
				timeRange: { start: st, end: et },
				...(params.service === undefined ? undefined : { service: params.service }),
				...(params.environment === undefined ? undefined : { environment: params.environment }),
				lastSeenPrecision,
				truncated:
					rows.length >= params.limit ||
					Arr.some([...perGroup.values()], (n) => n >= CH.DEPLOYMENTS_PER_SERVICE_CAP),
				versions,
			}
		}),
		render: (output) => {
			const { versions } = output
			const pairs = comparisons(versions)
			const first = pairs[0]
			return {
				title: "Service Deployments",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Service", output.service],
					["Environment", output.environment],
					["Last seen precision", output.lastSeenPrecision],
				],
				...(versions.length === 0
					? {
							empty: {
								message: "No versioned traffic in this window.",
								hints: [
									"Versions come from the `vcs.ref.head.revision` resource attribute; a service that does not set it is not listed.",
									"Widen start_time/end_time, or check the service name with list_services.",
								],
							},
						}
					: undefined),
				blocks:
					versions.length === 0
						? []
						: [
								...(pairs.length === 0
									? []
									: [
											doc.heading("Newest vs previous version"),
											doc.table(
												[
													"Service",
													"Env",
													"New",
													"Previous",
													"Error rate",
													"Change",
													"P95",
													"Previous P95",
												],
												Arr.map(pairs, ({ current, previous }) => [
													current.service,
													current.environment,
													shortSha(current.commitSha),
													shortSha(previous.commitSha),
													formatPercent(current.errorRate),
													formatPointsDelta(current.errorRate, previous.errorRate),
													formatDurationFromMs(current.p95Ms),
													formatDurationFromMs(previous.p95Ms),
												]),
											),
										]),
								doc.heading("All versions"),
								doc.table(
									[
										"Service",
										"Env",
										"Commit",
										"First seen",
										"Last seen",
										"Spans",
										"Error rate",
										"P95",
										"Live",
									],
									Arr.map(versions, (v) => [
										v.service,
										v.environment,
										shortSha(v.commitSha),
										v.firstSeen,
										v.lastSeen,
										formatNumber(v.spanCount),
										formatPercent(v.errorRate),
										formatDurationFromMs(v.p95Ms),
										v.live ? "yes" : "",
									]),
								),
							],
				...(output.truncated
					? { truncation: { shown: versions.length, noun: "service versions" } }
					: undefined),
				next:
					first === undefined
						? Arr.map(versions.slice(0, 1), (v) =>
								doc.next("diagnose_service", { service: v.service }, "check its health"),
							)
						: [
								doc.next(
									"compare_periods",
									{ around_time: first.current.firstSeen, service: first.current.service },
									`before/after the ${shortSha(first.current.commitSha)} rollout`,
								),
								doc.next(
									"find_errors",
									{ service: first.current.service, start_time: first.current.firstSeen },
									"errors since the new version started",
								),
							],
			}
		},
	})
}
