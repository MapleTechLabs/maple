import { Number as Num } from "effect"

export const SERVICE_NAME = "checkout"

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
