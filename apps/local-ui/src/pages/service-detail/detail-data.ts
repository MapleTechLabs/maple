/** One service's overview, operations, charts and profile for the Local service detail tests and baselines. */
import { Number as Num, Array as Arr } from "effect"
import { TEST_NOW_MS } from "../../testing/context"

export const SERVICE_NAME = "checkout"

export const FIXTURE_OVERVIEW = {
	stats: {
		serviceName: "checkout",
		serviceNamespaces: ["shop"],
		deploymentEnvironments: ["production", "staging"],
		spanCount: 12_400,
		errorCount: 124,
		errorRate: 0.01,
		p50LatencyMs: 12.4,
		p95LatencyMs: 1_480,
		p99LatencyMs: 2_400,
		logCount: 0,
	},
	firstSeenMs: Num.subtract(TEST_NOW_MS, Num.multiply(40, 60_000)),
}

const operation = (spanName: string, spanCount: number, errorCount: number) => ({
	spanName,
	spanCount,
	estimatedSpanCount: 0,
	errorCount,
	estimatedErrorCount: 0,
	errorRate: spanCount > 0 ? Num.divideUnsafe(errorCount, spanCount) : Number.NaN,
	avgDurationMs: 42.5,
	p50DurationMs: 31,
	p95DurationMs: 180,
	p99DurationMs: 920,
})

export const FIXTURE_OPERATIONS = [
	operation("POST /api/checkout", 8_200, 120),
	operation("GET /api/cart", 3_900, 0),
	operation("charge card", 300, 4),
]

const MINUTES = [25, 30, 35, 40, 45, 50, 55]

export const FIXTURE_SERIES = Arr.flatMap(MINUTES, (minute, index) => [
	{
		bucket: `2026-10-01T11:${minute}:00.000Z`,
		series: "POST /api/checkout",
		value: Num.sum(1_100, Num.multiply(index, 20)),
	},
	{
		bucket: `2026-10-01T11:${minute}:00.000Z`,
		series: "GET /api/cart",
		value: Num.subtract(540, Num.multiply(index, 10)),
	},
])

export const FIXTURE_GOLDEN = Arr.map(MINUTES, (minute, index) => ({
	bucketMs: Date.UTC(2026, 9, 1, 11, minute),
	count: Num.sum(1_600, Num.multiply(index, 15)),
	errorRate: index === 3 ? 0.04 : 0.01,
	p50Ms: Num.sum(30, index),
	p95Ms: Num.sum(170, Num.multiply(index, 4)),
	p99Ms: Num.sum(880, Num.multiply(index, 9)),
	apdexScore: 0.94,
}))

export const FIXTURE_PROFILE = {
	sampleType: "cpu",
	sampleUnit: "nanoseconds",
	totalValue: 9_000_000_000,
	totalStacks: 3,
	durationNano: 60_000_000_000,
	stacks: [
		{
			frames: ["main", "handle", "charge"],
			files: ["main.go", "http.go", "pay.go"],
			lines: [10, 42, 7],
			value: 6_000_000_000,
		},
		{
			frames: ["main", "handle", "render"],
			files: ["main.go", "http.go", "view.go"],
			lines: [10, 42, 88],
			value: 2_500_000_000,
		},
		{ frames: ["main", "gc"], files: ["main.go", "runtime.go"], lines: [10, 1], value: 500_000_000 },
	],
}
