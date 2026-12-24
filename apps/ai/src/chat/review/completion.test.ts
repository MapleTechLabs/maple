import { MAPLE_NATIVE_SESSION_ID_ATTR } from "@maple/domain/gen-ai"

import { Effect, Result, Array as Arr } from "effect"
import { assert, describe, it } from "vitest"
import {
	type PrReviewFindingSubmission,
	type PrReviewSubmission,
	type SubmitPrReviewRequest,
} from "@maple/domain/http"
import { type CompletionRun, SUBMIT_REVIEW } from "../completion"
import { makeRunUsage } from "../usage"
import { type ChildFindings, makeChildFindings } from "./child-findings"
import { RECORD_FINDING, reviewCompletion, type SubmitReview } from "./completion"
import type { ReviewCoverage } from "./coverage"
import { makeReviewLedger, type ReviewLedger } from "./ledger"

const SESSION_ATTRIBUTES = { [MAPLE_NATIVE_SESSION_ID_ATTR]: "session-1" }

const runFor = (partial = false): CompletionRun => ({
	turnId: "msg-1",
	usage: makeRunUsage(),
	modelName: "@cf/test/model",
	partial,
	sessionAttributes: SESSION_ATTRIBUTES,
	content: "record",
})

/** Nothing unread and no whole-diff read: a pass whose coverage nobody is checking. */
const UNWATCHED: ReviewCoverage = {
	observe: () => {},
	observeHunted: () => {},
	unread: () => [],
	unreadByPass: () => [],
	wholeDiff: () => false,
	progress: () => ({ due: [], read: [] }),
}

/** The review completion an unattended pass is handed, with the turn's state defaulted. */
const reviewFor = (
	submit: SubmitReview,
	options: {
		readonly partial?: boolean
		readonly coverage?: ReviewCoverage
		readonly ledger?: ReviewLedger
		readonly childFindings?: ChildFindings
	} = {},
) => {
	const completion = reviewCompletion(
		{ kind: "autonomous" },
		{
			coverage: options.coverage ?? UNWATCHED,
			ledger: options.ledger ?? makeReviewLedger(),
			childFindings: options.childFindings ?? makeChildFindings(),
		},
		submit,
	)
	assert.isDefined(completion)
	return completion(runFor(options.partial))
}

describe("reviewCompletion", () => {
	describe("with files unread", () => {
		const coverage = (unread: ReadonlyArray<string>, wholeDiff = true): ReviewCoverage => ({
			observe: () => {},
			observeHunted: () => {},
			unread: () => unread,
			unreadByPass: () => unread,
			wholeDiff: () => wholeDiff,
			progress: () => ({ due: [], read: [] }),
		})
		const recording = () => {
			const filed: Array<unknown> = []
			const submit: SubmitReview = (request) => Effect.sync(() => filed.push(request))
			return { filed, submit }
		}
		const submitWith = (
			submit: SubmitReview,
			unread: ReadonlyArray<string>,
			partial = false,
			wholeDiff = true,
		) => {
			const completion = reviewFor(submit, { partial, coverage: coverage(unread, wholeDiff) })
			assert.isDefined(completion)
			return {
				completion: completion,
				call: (submission: PrReviewSubmission) =>
					Effect.runPromise(Effect.result(completion.handlers[SUBMIT_REVIEW](submission))),
			}
		}
		const CLEAN: PrReviewSubmission = { verdict: "clean", summary: "Adds a retry to the order client." }

		it("refuses the first submission, naming the files, and records the second", async () => {
			const { filed, submit } = recording()
			const { completion, call } = submitWith(submit, ["src/b.ts"])

			const first = await call(CLEAN)
			assert.isTrue(Result.isFailure(first))
			assert.include(Result.isFailure(first) ? first.failure.message : "", "src/b.ts")
			assert.lengthOf(filed, 0)
			assert.isFalse(completion.submitted())

			const second = await call(CLEAN)
			assert.isTrue(Result.isSuccess(second))
			assert.lengthOf(filed, 1)
			assert.isTrue(completion.submitted())
		})
	})

	describe("with a child reviewer's warning", () => {
		const CHILD_ANSWER =
			"src/capture.ts:213 | warn | correctness | Queue can finish before the forced capture starts | " +
			"A slow forced start lets the consumer ack the old session | Enqueue after the start returns | -\n" +
			"src/capture.ts:40 | info | maintainability | Constant duplicated | Drifts | Share it | -"
		const submitWith = (partial = false) => {
			const filed: Array<SubmitPrReviewRequest> = []
			const children = makeChildFindings()
			children.observe(CHILD_ANSWER)
			const completion = reviewFor((request) => Effect.sync(() => filed.push(request)), {
				partial,
				childFindings: children,
			})
			const call = (submission: PrReviewSubmission) =>
				Effect.runPromise(Effect.result(completion.handlers[SUBMIT_REVIEW](submission)))
			return { filed, call }
		}
		const CLEAN: PrReviewSubmission = { verdict: "clean", summary: "Moves capture onto a queue." }

		it("refuses a review that drops it, then files it as the child reported it", async () => {
			{
				const { filed, call } = submitWith()

				const first = await call(CLEAN)
				assert.isTrue(Result.isFailure(first))
				assert.include(Result.isFailure(first) ? first.failure.message : "", "src/capture.ts:213")
				assert.notInclude(Result.isFailure(first) ? first.failure.message : "", "src/capture.ts:40")
				assert.lengthOf(filed, 0)

				assert.isTrue(Result.isSuccess(await call(CLEAN)))
				assert.deepStrictEqual(
					Arr.map(Arr.getUnsafe(filed, 0).report.findings, (finding) => [
						finding.path,
						finding.line,
						finding.severity,
					]),
					[["src/capture.ts", 213, "warn"]],
				)
				assert.equal(Arr.getUnsafe(filed, 0).report.verdict, "issues")
			}
			{
				// files a child's observability warning without an audit id as a correctness finding
				const filed: Array<SubmitPrReviewRequest> = []
				const children = makeChildFindings()
				children.observe(
					"src/queue.ts:7 | warn | observability | Consumer has no span | Untraced | Wrap it | -",
				)
				const completion = reviewFor((request) => Effect.sync(() => filed.push(request)), {
					childFindings: children,
				})
				const call = () => Effect.runPromise(Effect.result(completion.handlers[SUBMIT_REVIEW](CLEAN)))
				assert.isTrue(Result.isFailure(await call()))
				assert.isTrue(Result.isSuccess(await call()))
				assert.deepStrictEqual(
					Arr.map(Arr.getUnsafe(filed, 0).report.findings, (finding) => [
						finding.path,
						finding.category,
					]),
					[["src/queue.ts", "correctness"]],
				)
			}
			{
				// counts a finding saved and repeated in the submission once
				const children = makeChildFindings()
				children.observe(
					Arr.join(
						[
							"src/capture.ts:213 | warn | correctness | Queue acks early | Why | Fix | -",
							"src/capture.ts:216 | warn | security | Secret in a log | Why | Fix | -",
						],
						"\n",
					),
				)
				const completion = reviewFor(() => Effect.void, { childFindings: children })
				const finding = {
					path: "src/capture.ts",
					line: 214,
					severity: "warn",
					category: "correctness",
					title: "Queue acks before the forced capture starts",
					body: "Why",
				}
				await Effect.runPromise(completion.handlers[RECORD_FINDING](finding))
				const result = await Effect.runPromise(
					Effect.result(completion.handlers[SUBMIT_REVIEW]({ ...CLEAN, findings: [finding] })),
				)
				assert.isTrue(Result.isFailure(result))
				assert.include(Result.isFailure(result) ? result.failure.message : "", "src/capture.ts:216")
			}
		})
	})
})

describe("reviewCompletion after a bug hunt", () => {
	const hunted = (line: number, severity: string) => ({
		path: "src/orders.ts",
		line,
		category: "correctness",
		severity,
		title: `Bug on line ${line}`,
		body: "It drops the last order.",
	})
	const CLEAN: PrReviewSubmission = { verdict: "clean", summary: "Adds a retry to the order client." }

	it("posts what the hunt found, notes included, without refusing, except what is dismissed", async () => {
		const filed: Array<SubmitPrReviewRequest> = []
		const childFindings = makeChildFindings()
		// The note beside the dismissed warning does not use up its dismissal.
		childFindings.addHunted([
			hunted(8, "info"),
			hunted(10, "warn"),
			hunted(50, "info"),
			hunted(90, "critical"),
		])
		const completion = reviewFor((request) => Effect.sync(() => filed.push(request)), { childFindings })
		await Effect.runPromise(
			completion.handlers[RECORD_FINDING]({
				path: "src/orders.ts",
				line: 91,
				severity: "warn",
				category: "security",
				title: "Order email goes to a span",
				body: "Every order.",
			}),
		)

		const result = await Effect.runPromise(
			Effect.result(
				completion.handlers[SUBMIT_REVIEW]({
					...CLEAN,
					childDismissals: [
						{ path: "src/orders.ts", line: 10, reason: "src/orders.ts:12 handles the last one" },
					],
				}),
			),
		)

		assert.isTrue(Result.isSuccess(result))
		// An unrelated finding saved beside a hunted one does not stand in for it.
		const { report } = Arr.getUnsafe(filed, 0)
		assert.deepStrictEqual(
			Arr.map(
				Arr.filter(report.findings, ({ category }) => category === "correctness"),
				({ line, severity }) => [line, severity],
			),
			[
				[90, "critical"],
				[8, "info"],
				[50, "info"],
			],
		)
		assert.equal(report.verdict, "issues")
	})
})

describe("record_finding", () => {
	const RETRY: PrReviewFindingSubmission = {
		path: "src/orders.ts",
		line: 42,
		category: "correctness",
		severity: "warn",
		title: "`retryFetch` re-sends POSTs that are not idempotent",
		body: "A timeout after the server committed charges the order twice.",
	}
	const setup = (unread: ReadonlyArray<string> = [], partial = false) => {
		const filed: Array<SubmitPrReviewRequest> = []
		const ledger = makeReviewLedger()
		const completion = reviewFor((request) => Effect.sync(() => filed.push(request)), {
			partial,
			coverage: {
				observe: () => {},
				observeHunted: () => {},
				unread: () => unread,
				unreadByPass: () => unread,
				wholeDiff: () => true,
				progress: () => ({ due: [], read: [] }),
			},
			ledger,
		})
		assert.isDefined(completion)
		const handlers = completion.handlers
		return {
			filed,
			ledger,
			save: (finding: PrReviewFindingSubmission) =>
				Effect.runPromise(Effect.result(handlers[RECORD_FINDING](finding))),
			submit: (submission: PrReviewSubmission) =>
				Effect.runPromise(Effect.result(handlers[SUBMIT_REVIEW](submission))),
		}
	}

	// An inline comment the author reads in ten seconds: the body says what breaks, the fix is below it.
	it("refuses an essay-length finding with what to cut, then saves the rewrite", async () => {
		{
			const { ledger, save } = setup()
			const essay = {
				...RETRY,
				body: Arr.join(
					Array.from({ length: 70 }, (_, i) => `word${i}`),
					" ",
				),
			}
			const refused = await save(essay)
			assert.isTrue(Result.isFailure(refused))
			const message = Result.isFailure(refused) ? refused.failure.message : ""
			assert.include(message, "src/orders.ts:42")
			assert.include(message, "its body is 70 words, over 60")
			assert.lengthOf(ledger.findings(), 0)
			assert.isTrue(Result.isSuccess(await save(RETRY)))
			assert.lengthOf(ledger.findings(), 1)
		}
		{
			// stops refusing length after a few tries, so a finding is never lost to it
			const { ledger, save } = setup()
			const essay = (line: number) => ({
				...RETRY,
				line,
				title: `finding ${line}`,
				suggestion: Arr.join(
					Array.from({ length: 40 }, () => "fix"),
					" ",
				),
			})
			const outcomes = []
			for (const line of [1, 2, 3, 4, 5]) outcomes.push(Result.isSuccess(await save(essay(line))))
			assert.deepStrictEqual(outcomes, [false, false, false, false, true])
			assert.lengthOf(ledger.findings(), 1)
		}
		{
			// refuses a submission with an overlong finding once, then records it as given
			const { filed, submit } = setup()
			const submission: PrReviewSubmission = {
				verdict: "issues",
				summary: "Adds a retry to the order client.",
				findings: [
					{
						...RETRY,
						body: Arr.join(
							Array.from({ length: 61 }, () => "w"),
							" ",
						),
					},
				],
			}
			const first = await submit(submission)
			assert.isTrue(Result.isFailure(first))
			assert.include(Result.isFailure(first) ? first.failure.message : "", "over 60")
			assert.isTrue(Result.isSuccess(await submit(submission)))
			assert.lengthOf(Arr.getUnsafe(filed, 0).report.findings, 1)
		}
		{
			// refuses a finding it could not post
			const { ledger, save } = setup()
			const result = await save({ ...RETRY, line: null })
			assert.isTrue(Result.isFailure(result))
			assert.lengthOf(ledger.findings(), 0)
		}
	})
})
