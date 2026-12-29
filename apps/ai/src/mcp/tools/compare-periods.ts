import { McpInvalidInputError, McpQueryError, type McpToolRegistrar } from "./types"
import {
	CH,
	MAX_LIST_RANGE_SECONDS,
	MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS,
	parseWarehouseDateTime,
} from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { MIN_RETENTION_DAYS } from "@maple/domain/retention"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import { CurrentMcpTenant } from "../tenant"
import { withTenantExecutor } from "../lib/query-warehouse"
import { resolveComparisonWindows, type Period } from "../lib/deploys"
import {
	formatDelta,
	formatPercent,
	formatPointsDelta,
	formatDurationFromMs,
	formatNumber,
} from "../lib/format"
import * as P from "../lib/params"
import { doc, type DocBlock } from "../lib/tool-doc"
import { Number as Num, Clock, Effect, Schema, Array as Arr, Option } from "effect"
import { ComparePeriodsOutput } from "@maple/mcp-outputs"

type Output = typeof ComparePeriodsOutput.Type
type RegressionFlag = NonNullable<Output["services"][number]["flags"]>[number]

type Row = typeof CH.servicePeriodRowSchema.Type

const fleetHours = Num.divideUnsafe(MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS, 3600)
const serviceHours = Num.divideUnsafe(MAX_LIST_RANGE_SECONDS, 3600)

// A single request in a long window must stay distinguishable from zero.
const formatRate = (rate: number) =>
	rate > 0 && rate < 0.001
		? rate.toLocaleString("en-US", { maximumSignificantDigits: 3 })
		: formatNumber(rate)

const durationSeconds = (p: Period) =>
	Num.divideUnsafe(Num.subtract(parseWarehouseDateTime(p.et), parseWarehouseDateTime(p.st)), 1000)

const traffic = (httpRequests: number, estimatedSpans: number, seconds: number) => ({
	httpRequests,
	httpRequestsPerSecond: Num.divideUnsafe(httpRequests, seconds),
	entrySpansPerSecond: Num.divideUnsafe(estimatedSpans, seconds),
})

const statsOf = (row: Row | undefined, seconds: number) => ({
	...traffic(row?.httpRequests ?? 0, row?.estimatedSpanCount ?? 0, seconds),
	throughput: row?.spanCount ?? 0,
	errorRate: row && row.spanCount > 0 ? Num.divideUnsafe(row.errorCount, row.spanCount) : 0,
	p95Ms: row?.p95LatencyMs ?? 0,
})

/** Sum counts before dividing so the overall rate covers the same services as the table. */
const overallOf = (services: ReadonlyMap<string, Row>, seconds: number) => {
	let totalSpans = 0
	let totalErrors = 0
	let httpRequests = 0
	let estimatedSpans = 0
	for (const row of services.values()) {
		totalSpans = Num.sum(totalSpans, row.spanCount)
		totalErrors = Num.sum(totalErrors, row.errorCount)
		httpRequests = Num.sum(httpRequests, row.httpRequests)
		estimatedSpans = Num.sum(estimatedSpans, row.estimatedSpanCount)
	}
	return {
		...traffic(httpRequests, estimatedSpans, seconds),
		totalSpans,
		totalErrors,
		errorRate: totalSpans > 0 ? Num.divideUnsafe(totalErrors, totalSpans) : 0,
	}
}

// A single long-lived source can extend the read horizon without retaining the
// rest of the organization's traffic. Compare against the organization policy.
const checkTraceRetention = Effect.fnUntraced(function* (
	windows: { readonly current: Period; readonly previous: Period },
	aroundTime: boolean,
) {
	const now = yield* Clock.currentTimeMillis
	const cutoff = (days: number) => Num.subtract(now, Num.multiply(days, 86_400_000))
	const periods = ["current", "previous"] as const
	const startsBefore = (days: number) => (name: (typeof periods)[number]) =>
		parseWarehouseDateTime(windows[name].st) < cutoff(days)
	// Every policy covers recent comparisons. Avoid a policy lookup on the common path.
	if (!Arr.some(periods, startsBefore(MIN_RETENTION_DAYS))) return
	const tenant = yield* CurrentMcpTenant
	const retention = yield* RetentionService
	// readHorizon can return defaults when policy loading fails. A comparison
	// needs the verified organization policy before treating missing traffic as zero.
	const policy = yield* retention.get(tenant.orgId).pipe(
		Effect.mapError(
			() =>
				new McpQueryError({
					pipeName: "compare_periods",
					message: "Could not verify the organization's trace retention. Retry the comparison.",
				}),
		),
	)
	const days = policy.days.traces
	const expired = Arr.filter(periods, startsBefore(days))
	if (expired.length === 0) return
	const affected = expired.length === 2 ? "Both periods start" : `The ${expired[0]} period starts`
	return yield* new McpInvalidInputError({
		message: `${affected} before this organization’s ${days}-day trace retention window. Choose two periods entirely within that window. For older entry span totals, use list_services for each period.`,
		parameter: aroundTime ? "around_time" : `${expired[0]}_start`,
	})
})

export function registerComparePeriodsTool(server: McpToolRegistrar) {
	server.define({
		name: "compare_periods",
		title: "Compare Periods",
		description: `Compare inbound HTTP requests/sec and entry spans/sec between two periods, overall and per service. Compare entry-span error rate and P95, and flag regressions (error_rate_up, latency_up, throughput_drop). Each period must be within trace retention and at most ${fleetHours} hours across services or ${serviceHours} hours with a service. Traffic rates are sampling-weighted over each full window. A drop uses HTTP requests/sec when observed, otherwise entry spans/sec.`,
		parameters: Schema.Struct({
			current_start: P.optionalWindowBound(
				"Start of the current period (default: 1 hour before current_end)",
			),
			current_end: P.optionalWindowBound("End of the current period (default: now)"),
			previous_start: P.optionalWindowBound(
				"Start of the previous period (default: the current period's length before previous_end)",
			),
			previous_end: P.optionalWindowBound("End of the previous period (default: current_start)"),
			around_time: P.optionalWindowBound(
				"Compare the 30 minutes before this time with the 30 minutes after it (both shorter when it was under 30 minutes ago); overrides the four period bounds",
			),
			service: P.service("Scope the comparison to this service (exact `service.name`)"),
			environment: P.environment(),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Comparing time periods", "Comparing against an earlier period"],
		handler: Effect.fn("McpTool.comparePeriods")(function* (params) {
			const windows = yield* resolveComparisonWindows(params)
			const curSt = windows.current.st
			const curEt = windows.current.et
			const prevSt = windows.previous.st
			const prevEt = windows.previous.et

			const service = params.service
			const environment = params.environment
			const currentSeconds = durationSeconds(windows.current)
			const previousSeconds = durationSeconds(windows.previous)
			if (currentSeconds <= 0 || previousSeconds <= 0)
				return yield* new McpInvalidInputError({
					message: "Both periods must have positive duration.",
					parameter: currentSeconds <= 0 ? "current_start" : "previous_start",
				})

			// Only service narrows the primary key. An environment filter still reads the fleet.
			const maxSeconds =
				service === undefined ? MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS : MAX_LIST_RANGE_SECONDS
			if (currentSeconds > maxSeconds || previousSeconds > maxSeconds)
				return yield* new McpInvalidInputError({
					message:
						service === undefined
							? `Each period can span at most ${fleetHours} hours across services. Shorten the periods or specify a service for up to ${serviceHours} hours each.`
							: `Each period can span at most ${serviceHours} hours for one service. Shorten the periods.`,
					parameter: currentSeconds > maxSeconds ? "current_start" : "previous_start",
				})

			yield* checkTraceRetention(windows, params.around_time !== undefined)

			const rows = yield* withTenantExecutor(
				Effect.gen(function* () {
					const executor = yield* WarehouseExecutor
					return yield* executor.compiledQuery(
						CH.compilePeriodCompare(
							CH.servicePeriodQuery({
								serviceName: service,
								environments: Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(environment), (environment) => [
										environment,
									]),
								),
							}),
							{
								orgId: executor.orgId,
								currentStart: curSt,
								currentEnd: curEt,
								previousStart: prevSt,
								previousEnd: prevEt,
							},
							CH.servicePeriodRowSchema,
						),
						{ profile: "aggregation", context: "comparePeriods" },
					)
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers("compare_periods")))
			const currentSvcMap = new Map<string, Row>()
			const previousSvcMap = new Map<string, Row>()
			for (const row of rows) {
				if (service !== undefined && service !== row.serviceName) continue
				const map = row.period === "current" ? currentSvcMap : previousSvcMap
				map.set(row.serviceName, row)
			}
			const allServiceNames = [...new Set([...currentSvcMap.keys(), ...previousSvcMap.keys()])]

			return {
				currentPeriod: { start: curSt, end: curEt },
				previousPeriod: { start: prevSt, end: prevEt },
				overall: {
					current: overallOf(currentSvcMap, currentSeconds),
					previous: overallOf(previousSvcMap, previousSeconds),
				},
				services: Arr.map(allServiceNames, (name) => {
					const current = statsOf(currentSvcMap.get(name), currentSeconds)
					const previous = statsOf(previousSvcMap.get(name), previousSeconds)
					const flags: Array<RegressionFlag> = []
					if (
						(previous.errorRate > 0 &&
							Num.divideUnsafe(current.errorRate, previous.errorRate) > 1.5) ||
						(previous.throughput > 0 && previous.errorRate === 0 && current.errorRate > 0.01)
					)
						flags.push("error_rate_up")
					if (previous.p95Ms > 0 && Num.divideUnsafe(current.p95Ms, previous.p95Ms) > 2)
						flags.push("latency_up")
					// Use the same signal on both sides, even if HTTP traffic vanished entirely.
					const rate =
						current.httpRequests > 0 || previous.httpRequests > 0
							? "httpRequestsPerSecond"
							: "entrySpansPerSecond"
					if (previous[rate] > 0 && Num.divideUnsafe(current[rate], previous[rate]) < 0.5)
						flags.push("throughput_drop")
					return { name, current, previous, flags }
				}),
				...Option.match(Option.fromUndefinedOr(service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(Option.fromUndefinedOr(environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
			}
		}),
		render: (output) => {
			const { current, previous } = output.overall
			const blocks: Array<DocBlock> = [
				doc.heading("Overall"),
				doc.table(
					["Metric", "Previous", "Current", "Change"],
					[
						[
							"HTTP requests/s",
							formatRate(previous.httpRequestsPerSecond),
							formatRate(current.httpRequestsPerSecond),
							formatDelta(current.httpRequestsPerSecond, previous.httpRequestsPerSecond),
						],
						[
							"Entry spans/s",
							formatRate(previous.entrySpansPerSecond),
							formatRate(current.entrySpansPerSecond),
							formatDelta(current.entrySpansPerSecond, previous.entrySpansPerSecond),
						],
						[
							"Entry spans (observed)",
							formatNumber(previous.totalSpans),
							formatNumber(current.totalSpans),
							formatDelta(current.totalSpans, previous.totalSpans),
						],
						[
							"Errors (observed)",
							formatNumber(previous.totalErrors),
							formatNumber(current.totalErrors),
							formatDelta(current.totalErrors, previous.totalErrors),
						],
						[
							"Error rate",
							formatPercent(previous.errorRate),
							formatPercent(current.errorRate),
							formatPointsDelta(current.errorRate, previous.errorRate),
						],
					],
				),
			]
			if (output.services.length > 0) {
				blocks.push(
					doc.heading("Per-Service"),
					doc.table(
						[
							"Service",
							"Prev HTTP req/s",
							"Curr HTTP req/s",
							"Prev entry spans/s",
							"Curr entry spans/s",
							"Prev Error Rate",
							"Curr Error Rate",
							"Prev P95",
							"Curr P95",
							"Flags",
						],
						Arr.map(output.services, (s) => [
							s.name,
							formatRate(s.previous.httpRequestsPerSecond),
							formatRate(s.current.httpRequestsPerSecond),
							formatRate(s.previous.entrySpansPerSecond),
							formatRate(s.current.entrySpansPerSecond),
							formatPercent(s.previous.errorRate),
							formatPercent(s.current.errorRate),
							formatDurationFromMs(s.previous.p95Ms),
							formatDurationFromMs(s.current.p95Ms),
							Arr.join(s.flags ?? [], ", ") || "-",
						]),
					),
				)
			}
			const regressions = Arr.filter(output.services, (s) => (s.flags ?? []).length > 0).slice(0, 3)
			const errorsUp = current.errorRate > previous.errorRate && current.errorRate > 0.01
			const next = [
				...Arr.map(regressions, (s) =>
					doc.next(
						"diagnose_service",
						{
							service: s.name,
							environment: output.environment,
							start_time: output.currentPeriod.start,
							end_time: output.currentPeriod.end,
						},
						"investigate regression",
					),
				),
				...(errorsUp
					? [
							doc.next(
								"find_errors",
								{
									service: output.service,
									environment: output.environment,
									start_time: output.currentPeriod.start,
									end_time: output.currentPeriod.end,
								},
								"categorize new errors",
							),
						]
					: []),
			]
			return {
				title: "Period Comparison",
				scope: [
					["Current", `${output.currentPeriod.start} to ${output.currentPeriod.end}`],
					["Previous", `${output.previousPeriod.start} to ${output.previousPeriod.end}`],
					["Service", output.service ?? "all services"],
					["Environment", output.environment],
					["HTTP", "Server spans with http.request.method or http.method"],
					[
						"Traffic rates",
						"Sampling-weighted per second over each full period. Sources with shorter retention may have partial coverage.",
					],
					["Errors and P95", "All entry spans (server, consumer and root spans)"],
				],
				blocks,
				next: next.length > 0 ? next : [doc.next("list_services", {}, "see current service health")],
			}
		},
	})
}
