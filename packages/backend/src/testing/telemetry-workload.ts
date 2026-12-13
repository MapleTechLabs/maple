import { floor } from "@maple/math"
import { DateTime, Number as Num, Array as Arr, String as Str } from "effect"
import { formatWarehouseDateTime } from "@maple/query-engine/datetime"

/**
 * The same checkout traffic for the HTTP and MCP drivers. Keep it within the tables' TTL
 * but outside the live minute. The extra rows catch missing tenant and time predicates.
 */
export const telemetryWorkload = (org: string, now = DateTime.nowUnsafe().epochMilliseconds) => {
	if (!/^\w+$/.test(org)) throw new Error("Expected a test organization identifier")
	const start = Num.subtract(Num.multiply(floor(Num.divideUnsafe(now, 3_600_000)), 3_600_000), 3_600_000)
	const at = (seconds: number) => formatWarehouseDateTime(Num.sum(start, Num.multiply(seconds, 1000)))
	const metric = "db.client.operation.duration"
	const spans = [
		[org, 5, "api", "Error", "/orders"],
		[org, 8, "api", "Ok", "/orders"],
		[org, 72, "worker", "Ok", "/payments"],
		["other_org", 5, "api", "Error", "/orders"],
		[org, 305, "api", "Error", "/orders"],
	] as const
	const spanRows = Arr.map(spans, ([tenant, seconds, service, status, route], i) => {
		const traceId = Str.padStart(32, "0")(String(Num.increment(i)))
		const spanId = Str.padStart(16, "0")(String(Num.increment(i)))
		return `('${tenant}', '${at(seconds)}', '${traceId}', '${spanId}', 'GET ${route}', 'Server', '${service}', 100000000, '${status}', 1, map('host.name', 'web'), map('http.route', '${route}', 'http.method', 'GET'))`
	})
	return {
		start: at(0),
		iso: (minute: number) =>
			DateTime.formatIso(DateTime.makeUnsafe(Num.sum(start, Num.multiply(minute, 60_000)))),
		end: at(300),
		metric,
		inserts: [
			`INSERT INTO logs (OrgId, Timestamp, TimestampTime, ServiceName, SeverityText, SeverityNumber, Body) VALUES
				('${org}', '${at(5)}', '${at(5)}', 'api', 'ERROR', 17, 'checkout timeout'),
				('${org}', '${at(8)}', '${at(8)}', 'api', 'INFO', 9, 'checkout retry'),
				('${org}', '${at(72)}', '${at(72)}', 'worker', 'ERROR', 17, 'payment timeout'),
				('other_org', '${at(5)}', '${at(5)}', 'api', 'ERROR', 17, 'checkout timeout'),
				('${org}', '${at(-5)}', '${at(-5)}', 'api', 'ERROR', 17, 'checkout timeout')`,
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SampleRate, ResourceAttributes, SpanAttributes) VALUES
				${Arr.join(spanRows, ", ")}`,
			`INSERT INTO metrics_exponential_histogram (OrgId, TimeUnix, ServiceName, MetricName, Scale, Count, Sum, PositiveOffset, PositiveBucketCounts, Min, Max, AggregationTemporality) VALUES
				('${org}', '${at(5)}', 'api', '${metric}', 0, 2, 32, 3, [2], 16, 16, 1),
				('${org}', '${at(72)}', 'api', '${metric}', 0, 1, 64, 5, [1], 64, 64, 1),
				('other_org', '${at(5)}', 'api', '${metric}', 0, 1, 512, 8, [1], 512, 512, 1),
				('${org}', '${at(-5)}', 'api', '${metric}', 0, 1, 512, 8, [1], 512, 512, 1)`,
		],
	}
}

/** Enforce the interactive budget on a dedicated run. Shared CI runners check read counts. */
export const timeTelemetryRead = async <A>(name: string, run: () => Promise<A>): Promise<A> => {
	if (process.env.MAPLE_CHECK_QUERY_LATENCY !== "1") return run()
	const start = performance.now()
	const result = await run()
	const ms = Num.subtract(performance.now(), start)
	const timing = `${name} took ${ms.toFixed(1)} ms`
	if (ms >= 500) throw new Error(`${timing}, expected less than 500 ms`)
	console.info(timing)
	return result
}
