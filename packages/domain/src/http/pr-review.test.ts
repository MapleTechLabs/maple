/**
 * `normalizePrReviewSubmission`: what a model's submission becomes, and what it never becomes.
 *
 * The schema at the tool boundary is lenient on purpose (see `AiTriageSubmission` for the
 * incident that made it so), which moves every guarantee a reader relies on into this function.
 */
import { assert, describe, it } from "vitest"
import {
	prReviewFailureReason,
	PrReviewCoverageUnit,
	type PrReviewFindingSubmission,
	PrReviewReport,
} from "./pr-review"
import {
	confidencePrReview,
	mentionsReviewer,
	normalizePrReviewFinding,
	normalizePrReviewSubmission,
	parseReplyCommand,
	reviewerMention,
	scorePrReview,
} from "./pr-review-rules"
import { Array as Arr, String as Str, Option } from "effect"

it("normalizePrReviewSubmission reads a one-word answer the model put quotes around", () => {
	const { report, submittedVerdict } = normalizePrReviewSubmission({
		verdict: '"issues"',
		summary: "x",
		tests: '"not_needed"',
		risk: '"High"',
		findings: [
			{ path: "a.ts", line: 1, severity: '"critical"', category: '"security"', title: "t", body: "b" },
		],
	})
	assert.strictEqual(submittedVerdict, "issues")
	const skipped = normalizePrReviewSubmission({ verdict: '"not_applicable"', summary: "x" })
	assert.strictEqual(skipped.report.verdict, "not_applicable")
	for (const verdict of [" **Clean** ", '"**clean**"'])
		assert.strictEqual(normalizePrReviewSubmission({ verdict, summary: "x" }).submittedVerdict, "clean")
	// Auto-approval needs a verdict the model stood by.
	for (const verdict of ["clean?", "clean*", '"clean', "(clean)", "not clean"])
		assert.isUndefined(normalizePrReviewSubmission({ verdict, summary: "x" }).submittedVerdict)
	assert.strictEqual(report.tests, "not_needed")
	assert.strictEqual(report.risk, "high")
	assert.strictEqual(report.findings[0]?.severity, "critical")
	assert.strictEqual(report.findings[0]?.category, "security")
})

it("normalizePrReviewSubmission", () => {
	{
		// keeps key changes and checks as trimmed bullets, however the list arrived
		const { report } = normalizePrReviewSubmission({
			verdict: "clean",
			summary: "Adds a retry.",
			keyChanges: ["- `retryFetch` retries GETs twice", "  ", "* Adds a jittered backoff"],
			checked: JSON.stringify(["POSTs are not retried (`client.ts:40`)"]),
		})
		assert.deepEqual(report.keyChanges, ["`retryFetch` retries GETs twice", "Adds a jittered backoff"])
		assert.deepEqual(report.checked, ["POSTs are not retried (`client.ts:40`)"])
		const bare = normalizePrReviewSubmission({ verdict: "clean", summary: "x", keyChanges: [] }).report
		assert.isUndefined(bare.keyChanges)
		assert.isUndefined(bare.checked)
	}
	{
		// reads a list the model sent as its JSON text
		// glm-5.3-flash sent `findings` as a string in prod; a strict decode ended the review early.
		const { report } = normalizePrReviewSubmission({
			findings: JSON.stringify([{ path: "src/a.ts", line: 3, title: "kept" }]),
			coverage: JSON.stringify([{ unit: "GET /a", instrumented: true }]),
			resolved: '["f1"]',
		})
		assert.deepEqual(
			Arr.map(report.findings, (finding) => finding.title),
			["kept"],
		)
		assert.equal(report.coverage[0]?.unit, "GET /a")
		assert.deepEqual(normalizePrReviewSubmission({ findings: "not json", resolved: '["f2"]' }).resolved, [
			"F2",
		])
		assert.equal(normalizePrReviewSubmission({ findings: "not json" }).report.findings.length, 0)
	}
	{
		// takes the earlier findings the reviewer dismissed, each with its reason
		const { dismissed } = normalizePrReviewSubmission({
			dismissed: [
				{ handle: "f1", reason: "It is a boolean, the reply was right." },
				{ handle: "F1", reason: "again" },
				{ handle: "F2" },
				{ handle: "nonsense", reason: "x" },
			],
		})
		assert.deepEqual(dismissed, [{ handle: "F1", reason: "It is a boolean, the reply was right." }])
		assert.deepEqual(
			normalizePrReviewSubmission({ dismissed: '[{"handle":"F3","reason":"an enum"}]' }).dismissed,
			[{ handle: "F3", reason: "an enum" }],
		)
	}
	{
		// keeps where a credential finding says its value comes from
		const { report } = normalizePrReviewSubmission({
			findings: [
				{
					path: "src/auth.ts",
					line: 50,
					category: "security",
					checkId: "PII-01",
					severity: "critical",
					title: "Bearer token logged",
					body: "b",
					source: " src/auth.ts:42 `const token = req.headers.authorization` ",
				},
			],
		})
		assert.equal(report.findings[0]?.source, "src/auth.ts:42 `const token = req.headers.authorization`")
	}
	{
		// keeps a long source whole, so a citation past 200 characters survives
		const source = `${Str.repeat(30)("Context. ")}src/auth.ts:42 \`const token = req.headers.authorization\``
		const { report } = normalizePrReviewSubmission({
			findings: [
				{
					path: "src/auth.ts",
					line: 50,
					category: "security",
					checkId: "PII-01",
					severity: "critical",
					title: "Bearer token logged",
					body: "b",
					source,
				},
			],
		})
		assert.equal(report.findings[0]?.source, source)
	}
})

describe("scorePrReview", () => {
	const withFindings = (severities: ReadonlyArray<string>) =>
		normalizePrReviewSubmission({
			findings: Arr.map(severities, (severity, line) => ({
				path: "a.ts",
				line: line + 1,
				checkId: "SPAN-01",
				severity,
				title: "x",
			})),
		}).report

	it("grades the score and never goes below zero", () => {
		assert.equal(scorePrReview(withFindings(["info"])).grade, "excellent")
		// 90 is the arithmetic, but a warn is a gap and a gap is never excellent.
		assert.equal(scorePrReview(withFindings(["warn"])).grade, "good")
		assert.equal(scorePrReview(withFindings(["critical"])).grade, "good")
		assert.equal(scorePrReview(withFindings(["critical", "critical"])).grade, "needs work")
		assert.deepEqual(scorePrReview(withFindings(Array(6).fill("critical"))), { score: 0, grade: "poor" })
	})
})

describe("mentions", () => {
	it("recognises the install's own App login and reads its command", () => {
		const mention = reviewerMention("maple-review-bot")
		assert.equal(mention, "@maple-review-bot")
		assert.equal(reviewerMention(undefined), "@maple")
		assert.equal(reviewerMention(" "), "@maple")
		assert.isTrue(mentionsReviewer("@maple-review-bot why?", mention))
		assert.isFalse(mentionsReviewer("@maple-review-bot why?"))
		assert.isFalse(mentionsReviewer("@maple-review-botx why?", mention))
		assert.isTrue(mentionsReviewer("@maple why?", mention))
		assert.equal(parseReplyCommand("@maple-review-bot fix it", mention).command, "fix")
		assert.equal(parseReplyCommand("hey @Maple-Review-Bot review", mention).command, "review")
		assert.isFalse(mentionsReviewer("```\n@maple fix\ntruncated before closing fence"))
		assert.equal(parseReplyCommand("```\n@maple fix\ntruncated before closing fence").command, "ask")
		assert.isTrue(mentionsReviewer("> ```\n> example\n\n@maple review"))
		assert.equal(parseReplyCommand("> ```\n> example\n\n@maple review").command, "review")
	})
})

describe("confidencePrReview", () => {
	const finding = (
		severity: "critical" | "warn" | "info",
		category: "correctness" | "security" | "performance" | "tests" = "correctness",
	) => ({
		path: "a.ts",
		line: 1,
		category,
		severity,
		title: "t",
		body: "b",
	})
	const reportWith = (
		findings: ReadonlyArray<ReturnType<typeof finding>>,
		extra: {
			readonly confidence?: number
			readonly tests?: "covered" | "partial" | "missing" | "not_needed"
			readonly risk?: "low" | "medium" | "high"
			readonly verdict?: "clean" | "issues" | "not_applicable"
			readonly unobservable?: boolean
			readonly unreviewed?: ReadonlyArray<string>
		} = {},
	) =>
		new PrReviewReport({
			verdict: extra.verdict ?? "clean",
			summary: "s",
			coverage:
				extra.unobservable === true
					? [
							new PrReviewCoverageUnit({
								unit: "cron",
								kind: "background",
								instrumented: false,
								evidence: "no span",
							}),
						]
					: [],
			findings,
			...Option.match(Option.fromUndefinedOr(extra.tests), {
				onNone: () => undefined,
				onSome: (tests) => ({ tests }),
			}),
			...Option.match(Option.fromUndefinedOr(extra.risk), {
				onNone: () => undefined,
				onSome: (risk) => ({ risk }),
			}),
			...Option.match(Option.fromUndefinedOr(extra.unreviewed), {
				onNone: () => undefined,
				onSome: (unreviewed) => ({ unreviewed }),
			}),
			...Option.match(Option.fromUndefinedOr(extra.confidence), {
				onNone: () => undefined,
				onSome: (confidence) => ({ confidence, confidenceReason: "why" }),
			}),
		})
	const score = (...args: Parameters<typeof reportWith>) =>
		confidencePrReview(reportWith(...args))?.confidence

	// "Likely safe to merge" beside a known bug is not true, whatever else the review found.
	it("holds an open correctness or performance warning at needs attention", () => {
		const bug = confidencePrReview(reportWith([finding("warn")], { tests: "covered", risk: "low" }))
		assert.equal(bug?.confidence, 6)
		assert.equal(bug?.reason, "Held at 6 because a correctness warning is open.")
		assert.equal(score([finding("warn", "performance")], { tests: "covered", risk: "low" }), 6)
		// Many ordinary defects still never read red without a danger.
		const many = Array.from({ length: 6 }, () => finding("warn"))
		assert.equal(score(many, { tests: "missing", risk: "high" }), 5)

		// caps on a critical, a security warning or an early end, and says why
		const one = confidencePrReview(reportWith([finding("critical")], { tests: "covered", risk: "low" }))
		assert.equal(one?.confidence, 4)
		assert.equal(one?.reason, "Held at 4 because a critical finding is open.")
		assert.equal(one?.cappedBy, "critical")
		assert.equal(
			confidencePrReview(reportWith([finding("critical")]), [finding("critical")])?.confidence,
			2,
		)
		assert.equal(score([finding("warn", "security")]), 4)
		assert.equal(confidencePrReview(reportWith([]), [], true)?.confidence, 6)
		// Below a danger cap there is no floor: a critical with missing tests reads red.
		assert.equal(score([finding("critical")], { tests: "missing", risk: "high" }), 4)
		assert.equal(score([finding("critical"), finding("warn"), finding("warn")], { tests: "missing" }), 3)
	})
})

it("normalizePrReviewFinding", () => {
	// posts one finding as submit_review would, and refuses one it cannot anchor
	assert.equal(normalizePrReviewFinding({ path: "src/a.ts", line: "12", title: "Bug" })?.line, 12)
	assert.isUndefined(normalizePrReviewFinding({ path: "src/a.ts", line: 0 }))
	assert.isUndefined(normalizePrReviewFinding({ path: "src/a.ts", line: 3, category: "observability" }))

	// keeps a privacy check id on a security finding, and no other id outside observability
	const checkIdOf = (category: string, checkId: string) =>
		normalizePrReviewFinding({ path: "src/a.ts", line: 3, category, checkId })?.checkId
	assert.equal(checkIdOf("security", "pii-01"), "PII-01")
	assert.isUndefined(checkIdOf("security", "SPAN-01"))
	assert.isUndefined(checkIdOf("correctness", "PII-01"))
	assert.equal(checkIdOf("observability", "SPAN-01"), "SPAN-01")
	const uncategorized = normalizePrReviewFinding({ path: "src/a.ts", line: 3, checkId: "PII-01" })
	assert.equal(uncategorized?.category, "security")
})

describe("prReviewFailureReason", () => {
	it("reads the reason an error starts with, and nothing from older errors", () => {
		assert.equal(prReviewFailureReason("time_limit: It ran out of time."), "time_limit")
		assert.isUndefined(prReviewFailureReason("no_review: the agent ended its pass"))
		assert.isUndefined(prReviewFailureReason(null))
	})
})

it("keeps a failure trace only when two steps name a plain path, a line and what happens", () => {
	const traceOf = (failureTrace: Exclude<PrReviewFindingSubmission["failureTrace"], undefined>) =>
		normalizePrReviewFinding({ path: "a.ts", line: 1, title: "t", body: "b", failureTrace })?.failureTrace
	const step = (line: number, path = "src/a.ts") => ({ path, line, what: `step ${line}` })
	assert.deepEqual(
		Arr.map(traceOf([step(1), { ...step(2), line: "2" }]) ?? [], ({ line, what }) => [line, what]),
		[
			[1, "step 1"],
			[2, "step 2"],
		],
	)
	// A list sent as JSON text reads the same.
	assert.lengthOf(traceOf(JSON.stringify([step(1), step(2)])) ?? [], 2)
	// Past the cap the end stays: it is where the failure is.
	assert.deepEqual(
		Arr.map(traceOf(Arr.map([1, 2, 3, 4, 5, 6, 7], (line) => step(line))) ?? [], ({ line }) => line),
		[3, 4, 5, 6, 7],
	)
	assert.isUndefined(traceOf([step(1)]))
	assert.isUndefined(traceOf([step(1), step(2, "../../other/repo/a.ts")]))
	assert.isUndefined(traceOf([step(1), { path: "a.ts", line: 0, what: "x" }]))
	assert.isUndefined(traceOf("not json"))
	assert.isUndefined(traceOf(null))
})
