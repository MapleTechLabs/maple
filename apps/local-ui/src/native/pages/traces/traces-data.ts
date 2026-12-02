/** Trace rows and facets for the Local traces list's tests and baselines. */
import { Array as Arr, DateTime, Option, String as Str } from "effect"
import { TEST_NOW_MS } from "../../testing/context"
import type { TraceFacets, TraceRow } from "./rows"

const at = (agoMs: number) => DateTime.makeUnsafe(TEST_NOW_MS - agoMs)

const row = (index: number): TraceRow => ({
	traceId: `${Str.padStart(4, "0")(String(index))}f92f3577b34da6a3ce929d0e0e4736`,
	startTime: at(30_000 + index * 60_000),
	durationMs: index === 0 ? 1_840.5 : 12 + index * 3.2,
	spanCount: index === 2 ? null : 4 + index,
	services: index % 3 === 0 ? ["web", "checkout", "payments"] : ["web"],
	rootSpanName: index % 2 === 0 ? "GET /api/cart" : "process-order",
	rootSpanKind: index % 2 === 0 ? "SPAN_KIND_SERVER" : "SPAN_KIND_INTERNAL",
	rootSpanAttributes:
		index % 2 === 0
			? {
					"http.method": "GET",
					"http.route": "/api/cart",
					"http.status_code": index === 4 ? "500" : "200",
				}
			: {},
	hasError: index === 4,
})

/** A full first page (25 rows), so the list offers more. */
export const FIXTURE_PAGE = Arr.makeBy(25, row)

/** A short page: the list ends. */
export const FIXTURE_SHORT_PAGE = Arr.take(FIXTURE_PAGE, 5)

export const FIXTURE_FACETS: TraceFacets = {
	services: [
		{ name: "web", count: 25 },
		{ name: "checkout", count: 9 },
	],
	spanNames: [
		{ name: "GET /api/cart", count: 13 },
		{ name: "process-order", count: 12 },
	],
	httpMethods: [{ name: "GET", count: 13 }],
	httpStatusCodes: [
		{ name: "200", count: 12 },
		{ name: "500", count: 1 },
	],
	deploymentEnvs: [{ name: "production", count: 25 }],
	namespaces: [],
	errorCount: 1,
	maybeDurationStats: Option.some({
		minDurationMs: 12,
		maxDurationMs: 1_840.5,
		p50DurationMs: 52,
		p95DurationMs: 640,
	}),
}
