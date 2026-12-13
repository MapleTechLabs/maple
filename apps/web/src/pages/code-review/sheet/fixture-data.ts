/** Review sheet fixtures: one review with every section, and its pull request's CI runs. */
import { CodeReviewCiRunsResponse, CodeReviewDetail, PrReviewId } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import { NOW, PAYMENTS } from "../fixture-data"

export const REVIEW = Schema.decodeSync(PrReviewId)("00000c02-0000-4000-8000-000000000001")
export const EARLIER = Schema.decodeSync(PrReviewId)("00000c02-0000-4000-8000-000000000002")

const HOUR = 3_600_000

export const reviewItem = {
	id: REVIEW,
	repositoryId: PAYMENTS,
	repositoryFullName: "acme-shop/payments",
	number: 7,
	title: "Retry card captures on gateway timeouts",
	url: "https://github.com/acme-shop/payments/pull/7",
	authorLogin: "octocat",
	headSha: Str.repeat(40)("a"),
	status: "completed",
	skipReason: null,
	verdict: "issues",
	score: 82,
	confidence: 7,
	findings: 2,
	criticalFindings: 1,
	commentUrl: "https://github.com/acme-shop/payments/pull/7#issuecomment-1",
	publishError: null,
	error: null,
	model: null,
	createdAt: Num.subtract(NOW, Num.multiply(2, HOUR)),
	finishedAt: Num.sum(Num.subtract(NOW, Num.multiply(2, HOUR)), 94_000),
	mergedAt: null,
} as const

const earlierItem = {
	...reviewItem,
	id: EARLIER,
	headSha: Str.repeat(40)("b"),
	verdict: "clean",
	findings: 0,
	criticalFindings: 0,
	createdAt: Num.subtract(NOW, Num.multiply(30, HOUR)),
	finishedAt: Num.sum(Num.subtract(NOW, Num.multiply(30, HOUR)), 60_000),
} as const

const report = {
	verdict: "issues",
	summary: "Adds a **retry** around card captures when the gateway times out.",
	keyChanges: ["Wraps `capture` in a bounded retry", "Adds a timeout metric"],
	checked: ["Idempotency keys are reused across retries"],
	confidence: 7,
	confidenceReason: "One critical finding on the retry path.",
	coverage: [],
	findings: [
		{
			path: "src/capture.ts",
			line: 42,
			endLine: 48,
			category: "correctness",
			severity: "critical",
			title: "A retry can capture twice",
			body: "The retry runs after a timeout even when the first capture succeeded.",
			handle: "F1",
		},
		{
			path: "src/metrics.ts",
			line: 9,
			category: "observability",
			severity: "info",
			title: "Name the metric after its unit",
			body: "Call it `capture.timeout.count`.",
		},
	],
	unreviewed: ["src/generated/schema.ts"],
	telemetry: {
		windowDays: 7,
		services: ["payments"],
		contractBreaks: [
			{
				kind: "span",
				name: "capture.charge",
				path: "src/capture.ts",
				line: 40,
				references: [{ kind: "alert", id: "a1", name: "Capture errors" }],
			},
		],
		hotFiles: [
			{
				path: "src/capture.ts",
				perDay: 12_400,
				operations: [
					{
						service: "payments",
						spanName: "POST /capture",
						perDay: 12_400,
						errorRate: 0.01,
						p95Ms: 180,
					},
				],
			},
		],
		linkedIssues: [],
		costNotes: [],
		added: [],
		removed: [],
	},
	beforeMerge: [
		{ kind: "secret", title: "Set GATEWAY_TIMEOUT_MS", source: "diff", done: true, doneBy: "octocat" },
		{ kind: "migration", title: "Run the captures migration", source: "reviewer" },
	],
}

const decodeDetail = Schema.decodeUnknownSync(CodeReviewDetail)

/** A review with every section the sheet draws. */
export const DETAIL = decodeDetail({
	review: reviewItem,
	report,
	checkRunUrl: "https://github.com/acme-shop/payments/runs/1",
	reviewUrl: "https://github.com/acme-shop/payments/pull/7#pullrequestreview-1",
	inputTokens: 52_000,
	outputTokens: 4_100,
	startedAt: Num.subtract(NOW, Num.multiply(2, HOUR)),
	history: [reviewItem, earlierItem],
	findings: [
		{
			id: "f1",
			reviewId: REVIEW,
			repositoryId: PAYMENTS,
			repositoryFullName: "acme-shop/payments",
			number: 7,
			pullRequestTitle: reviewItem.title,
			pullRequestUrl: reviewItem.url,
			handle: "F1",
			path: "src/capture.ts",
			line: 42,
			category: "correctness",
			severity: "critical",
			title: "A retry can capture twice",
			status: "open",
			reactionsUp: 1,
			reactionsDown: 0,
			createdAt: Num.subtract(NOW, Num.multiply(2, HOUR)),
		},
	],
	postMerge: {
		deploy: {
			service: "payments",
			environment: "production",
			commitSha: Str.repeat(40)("c"),
			firstSeen: Num.subtract(NOW, HOUR),
			exact: true,
		},
		windowMinutes: 60,
		operations: [
			{
				service: "payments",
				spanName: "POST /capture",
				before: { perHour: 500, errorRate: 0.01, p95Ms: 180 },
				after: { perHour: 510, errorRate: 0.04, p95Ms: 240 },
				regressed: true,
			},
		],
		newIssues: [],
		linkedIssues: [],
		missing: [],
		verdict: "regressed",
	},
})

/** A skipped review: no report, one review of the pull request. */
export const SKIPPED = decodeDetail({
	review: {
		...reviewItem,
		status: "skipped",
		skipReason: "draft",
		verdict: null,
		score: null,
		confidence: null,
		findings: 0,
		criticalFindings: 0,
		commentUrl: null,
		finishedAt: null,
		authorLogin: null,
	},
	report: null,
	checkRunUrl: null,
	reviewUrl: null,
	inputTokens: null,
	outputTokens: null,
	startedAt: null,
	history: [],
	findings: [],
})

/** A failed review whose comment never posted. */
export const FAILED = decodeDetail({
	review: {
		...reviewItem,
		status: "failed",
		verdict: null,
		error: null,
		publishError: "Resource not accessible by integration",
	},
	report: null,
	checkRunUrl: null,
	reviewUrl: null,
	inputTokens: 52_000,
	outputTokens: null,
	startedAt: null,
	history: [],
	findings: [],
})

const decodeRuns = Schema.decodeUnknownSync(CodeReviewCiRunsResponse)

const run = (index: number, result: string) => ({
	traceId: Str.padStart(32, "0")(String(index)),
	pipeline: index === 1 ? "CI / build and test with a very long pipeline name" : "CI / lint",
	repository: "acme-shop/payments",
	branch: "retry-captures",
	revision: Str.repeat(40)("a"),
	runId: String(Num.sum(1000, index)),
	attempt: index === 2 ? 2 : 1,
	trigger: "pull_request",
	actor: "octocat",
	pullRequest: 7,
	result,
	durationMs: Num.multiply(61_000, index),
	startedAt: Num.subtract(NOW, Num.multiply(index, HOUR)),
	url: `https://github.com/acme-shop/payments/actions/runs/${Num.sum(1000, index)}`,
	failedJobs: [],
})

export const RUNS = decodeRuns({ runs: [run(1, "success"), run(2, "failure")], nextCursor: null })
export const MORE_RUNS = decodeRuns({
	runs: Arr.map(Arr.range(1, 3), (index) => run(index, "success")),
	nextCursor: `${NOW}_${Str.repeat(32)("f")}`,
})
export const NO_RUNS = decodeRuns({ runs: [], nextCursor: null })
