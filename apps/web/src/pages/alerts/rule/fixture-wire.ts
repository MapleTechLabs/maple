/** The rule page's wire fixtures: what the API answers for one rule, shared by tests and the lab. */
import { AlertCheckDocument } from "@maple/domain/http"
import { DateTime, Number as Num, Array as Arr, Schema } from "effect"
import { NOW } from "../../../kit/alert-test-rows"
import { incidentChecks, incidentPreview, incidentSilence } from "../incident/fixture-wire"

const MINUTE = 60_000

type CheckFields = Partial<typeof AlertCheckDocument.Encoded>

/** One recorded evaluation of rule 2, `minutesAgo` before `NOW`. */
export const ruleCheck = (minutesAgo: number, fields: CheckFields = {}): AlertCheckDocument =>
	Schema.decodeSync(AlertCheckDocument)({
		timestamp: DateTime.formatIso(
			DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(minutesAgo, MINUTE))),
		),
		groupKey: "__total__",
		status: "healthy",
		skipReason: null,
		signalType: "p95_latency",
		comparator: "gt",
		threshold: 800,
		thresholdUpper: null,
		observedValue: 420,
		sampleCount: 312,
		windowMinutes: 5,
		windowStart: DateTime.formatIso(
			DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(Num.sum(minutesAgo, 5), MINUTE))),
		),
		windowEnd: DateTime.formatIso(
			DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(minutesAgo, MINUTE))),
		),
		consecutiveBreaches: 0,
		consecutiveHealthy: 1,
		incidentId: null,
		incidentTransition: "none",
		level: null,
		evaluationDurationMs: 120,
		errorMessage: null,
		errorCategory: null,
		...fields,
	})

/** Ten checks a minute apart: healthy, then breached, with the incident opening in between. */
export const RULE_CHECKS: ReadonlyArray<AlertCheckDocument> = Arr.map(Arr.range(1, 10), (minutesAgo) =>
	minutesAgo <= 4
		? ruleCheck(minutesAgo, {
				status: "breached",
				observedValue: Num.sum(1640, Num.multiply(minutesAgo, 20)),
				consecutiveBreaches: Num.subtract(5, minutesAgo),
				consecutiveHealthy: 0,
				incidentTransition: minutesAgo === 3 ? "opened" : minutesAgo < 3 ? "continued" : "none",
			})
		: ruleCheck(minutesAgo, { observedValue: Num.sum(400, Num.multiply(minutesAgo, 3)) }),
)

export type ChecksPage = Readonly<{
	checks: ReadonlyArray<AlertCheckDocument>
	hasMore: boolean
	nextCursor: string | null
	summary: ReturnType<typeof incidentChecks>
}>

/** The newest checks page with its window summary; `nextCursor` set means more to load. */
export const rulePage = (
	checks: ReadonlyArray<AlertCheckDocument> = RULE_CHECKS,
	nextCursor: string | null = null,
): ChecksPage => ({
	checks,
	hasMore: nextCursor !== null,
	nextCursor,
	summary: incidentChecks(),
})

/** A page whose summary has no buckets: the rail reads the checks themselves. */
export const bareRulePage = (checks: ReadonlyArray<AlertCheckDocument>): ChecksPage => ({
	checks,
	hasMore: false,
	nextCursor: null,
	summary: {
		bucketSeconds: 60,
		totals: {
			total: checks.length,
			breached: Arr.filter(checks, (c) => c.status === "breached").length,
			healthy: Arr.filter(checks, (c) => c.status === "healthy").length,
			skipped: Arr.filter(checks, (c) => c.status === "skipped").length,
			error: Arr.filter(checks, (c) => c.status === "error").length,
			transitions: Arr.filter(checks, (c) => c.incidentTransition !== "none").length,
		},
		points: [],
	},
})

/** A raw SQL rule's timed checks, one slow and one that timed out. */
export const SQL_CHECKS: ReadonlyArray<AlertCheckDocument> = Arr.map(Arr.range(1, 12), (minutesAgo) =>
	ruleCheck(minutesAgo, {
		signalType: "raw_query",
		threshold: 10,
		observedValue: minutesAgo === 4 ? null : 3,
		status: minutesAgo === 4 ? "error" : "healthy",
		errorMessage: minutesAgo === 4 ? "Query exceeded its 30s time limit" : null,
		evaluationDurationMs:
			minutesAgo === 4
				? 30_000
				: minutesAgo === 7
					? 26_000
					: Num.sum(1_200, Num.multiply(minutesAgo, 90)),
	}),
)

export const rulePreview = () => incidentPreview()

/** A silence over the whole of rule 2, in force at `NOW` for another hour. */
export const ruleSilence = () => incidentSilence()
