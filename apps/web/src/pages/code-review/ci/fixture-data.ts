/** CI tab fixture answers both page versions are drawn from (baselines, native tests, the lab). */
import { CodeReviewCiAnalytics, CodeReviewCiRunsResponse, GithubIntegrationStatus } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import { GITHUB, NOW } from "../fixture-data"

const HOUR = 3_600_000
const DAY = Num.multiply(24, HOUR)

const totals = (runs: number, failed: number) => ({
	runs,
	succeeded: Num.subtract(Num.subtract(runs, failed), runs === 0 ? 0 : 1),
	failed,
	cancelled: runs === 0 ? 0 : 1,
	p50DurationMs: runs === 0 ? null : 184_000,
	p95DurationMs: runs === 0 ? null : 612_000,
	totalDurationMs: Num.multiply(runs, 240_000),
	jobs: Num.multiply(runs, 4),
	p50QueueMs: runs === 0 ? null : 7_000,
	p95QueueMs: runs === 0 ? null : 41_000,
})

const sha = (char: string) => Str.repeat(40)(char)
const traceId = (index: number) => Str.padStart(32, "0")(String(index))

const pipeline = (
	name: string,
	repository: string,
	runs: number,
	failed: number,
	red: Record<string, unknown> | null,
) => ({
	owner: "acme-shop",
	repository,
	pipeline: name,
	runs,
	failed,
	cancelled: 0,
	p50DurationMs: 180_000,
	p95DurationMs: 540_000,
	totalDurationMs: Num.multiply(runs, 200_000),
	lastResult: failed > 0 ? "failure" : "success",
	lastStartedAt: Num.subtract(NOW, Num.multiply(2, HOUR)),
	red,
})

const job = (name: string, pipelineName: string, runs: number, failed: number) => ({
	owner: "acme-shop",
	repository: "payments",
	pipeline: pipelineName,
	job: name,
	runs,
	failed,
	cancelled: 0,
	retried: failed,
	p50DurationMs: 90_000,
	p95DurationMs: 300_000,
	totalDurationMs: Num.multiply(runs, 100_000),
	p50QueueMs: 5_000,
	p95QueueMs: 30_000,
})

const decodeAnalytics = Schema.decodeUnknownSync(CodeReviewCiAnalytics)

const series = (scale: number) =>
	Arr.map(Arr.range(1, 7), (day) => ({
		bucket: Num.subtract(NOW, Num.multiply(day, DAY)),
		succeeded: Num.multiply(scale, Num.sum(10, day)),
		failed: Num.multiply(scale, Num.remainder(day, 3)),
		cancelled: Num.multiply(scale, Num.remainder(day, 2)),
		p50DurationMs: scale === 0 ? null : Num.sum(170_000, Num.multiply(day, 1_000)),
		p95DurationMs: scale === 0 ? null : Num.sum(500_000, Num.multiply(day, 5_000)),
	}))

/** A busy week: a workflow failing with its trace kept, one whose trace expired, a green one. */
export const CI_ANALYTICS = decodeAnalytics({
	startTime: Num.subtract(NOW, Num.multiply(7, DAY)),
	endTime: NOW,
	bucketSeconds: 86_400,
	current: totals(120, 14),
	previous: totals(96, 9),
	series: series(1),
	pipelines: [
		pipeline("CI", "payments", 64, 9, {
			failedRuns: 3,
			since: Num.subtract(NOW, Num.multiply(5, HOUR)),
			firstFailedRevision: sha("b"),
			firstFailedTraceId: traceId(901),
			lastGreenRevision: sha("c"),
			lastGreenAt: Num.subtract(NOW, Num.multiply(6, HOUR)),
		}),
		pipeline("Nightly E2E", "checkout", 7, 5, {
			failedRuns: 1,
			since: Num.subtract(NOW, Num.multiply(40, DAY)),
			firstFailedRevision: sha("d"),
			firstFailedTraceId: traceId(902),
			lastGreenRevision: null,
			lastGreenAt: null,
		}),
		pipeline("Deploy", "", 49, 0, null),
	],
	jobs: [job("build", "CI", 64, 2), job("e2e (chromium)", "Nightly E2E", 7, 5), job("lint", "CI", 64, 0)],
})

/** No run in the window. */
export const NO_CI_ANALYTICS = decodeAnalytics({
	startTime: Num.subtract(NOW, Num.multiply(7, DAY)),
	endTime: NOW,
	bucketSeconds: 86_400,
	current: totals(0, 0),
	previous: totals(0, 0),
	series: series(0),
	pipelines: [],
	jobs: [],
})

const failedJob = (index: number) => ({
	job: `test (shard ${index})`,
	reason: index === 2 ? "" : `Process completed with exit code ${index}`,
	url:
		index === 3
			? "javascript:alert(1)"
			: `https://github.com/acme-shop/payments/actions/runs/2001/job/${index}`,
})

const run = (index: number, overrides: Record<string, unknown> = {}) => ({
	traceId: traceId(index),
	pipeline: "CI",
	repository: "acme-shop/payments",
	branch: "main",
	revision: sha("a"),
	runId: String(Num.sum(2000, index)),
	attempt: 1,
	trigger: "push",
	actor: "ada-l",
	pullRequest: null,
	result: "success",
	durationMs: Num.multiply(60_000, index),
	startedAt: Num.subtract(NOW, Num.multiply(index, HOUR)),
	url: `https://github.com/acme-shop/payments/actions/runs/${Num.sum(2000, index)}`,
	failedJobs: [],
	...overrides,
})

const decodeRuns = Schema.decodeUnknownSync(CodeReviewCiRunsResponse)

const RUN_ROWS = [
	run(1, {
		result: "failure",
		branch: "retry-captures-with-a-branch-name-long-enough-to-truncate",
		pullRequest: 7,
		trigger: "pull_request",
		failedJobs: Arr.map(Arr.range(1, 5), failedJob),
	}),
	run(2, { attempt: 2, pullRequest: 8, url: "not a url" }),
	run(3, { result: "cancellation", branch: "", revision: "", actor: "" }),
	// Older than the traces keep: no trace link.
	run(4, {
		startedAt: Num.subtract(NOW, Num.multiply(45, DAY)),
		pipeline: "Nightly E2E",
		repository: "acme-shop/checkout",
	}),
]

export const CI_RUNS = decodeRuns({ runs: RUN_ROWS, nextCursor: null })
export const RUNS_CURSOR = `${Num.subtract(NOW, Num.multiply(4, HOUR))}_${Str.repeat(32)("f")}`
export const MORE_CI_RUNS = decodeRuns({ runs: RUN_ROWS, nextCursor: RUNS_CURSOR })
export const NEXT_CI_RUNS = decodeRuns({
	runs: Arr.map(Arr.range(5, 6), (index) => run(index)),
	nextCursor: null,
})
export const NO_CI_RUNS = decodeRuns({ runs: [], nextCursor: null })

/** GitHub connected with CI traces off: an unfiltered empty window shows the on-ramp. */
export const GITHUB_NO_CI = Schema.decodeSync(GithubIntegrationStatus)({
	...Schema.encodeSync(GithubIntegrationStatus)(GITHUB),
	ciTracesEnabled: false,
})
