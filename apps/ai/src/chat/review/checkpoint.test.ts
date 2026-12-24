/**
 * A review's progress across the attempts a Durable Object reset starts, and what is filed when
 * the session gives the review up. Fed the real renderers' answers, since coverage reads them back.
 */
import { PrReviewFinding, type PullRequestFile } from "@maple/domain/http"
import { Array as Arr, Effect, Option } from "effect"
import { assert, describe, it } from "@effect/vitest"
import { renderChangedFiles, renderFileDiffs } from "../../mcp/tools/pull-request"
import {
	checkpointedReviewState,
	decodeReviewCheckpoint,
	encodeReviewCheckpoint,
	fileAbandonedReview,
	type ReviewCheckpoint,
} from "./checkpoint"

const file = (path: string): PullRequestFile => ({
	path,
	previousPath: null,
	status: "modified",
	additions: 1,
	deletions: 0,
	patch: "@@ -1 +1 @@\n+x",
})
const FILES = [file("src/a.ts"), file("src/b.ts"), file("src/c.ts")]
const listing = Arr.getUnsafe(renderChangedFiles("octo/shop", 7, FILES).content, 0).text
const diffs = (...paths: Array<string>) =>
	Arr.getUnsafe(renderFileDiffs("octo/shop", 7, FILES, paths).content, 0).text

const finding = (line: number, title: string) =>
	new PrReviewFinding({
		path: "src/a.ts",
		line,
		category: "correctness",
		severity: "warn",
		title,
		body: "It breaks on an empty list.",
	})
const CHILD_ANSWER =
	"src/b.ts:1 | warn | correctness | Off by one | The loop skips the last item | Use <= | -"

/** An attempt whose checkpoint writes land in `store`, as the session's row would. */
const attempt = (store: { current: Option.Option<ReviewCheckpoint> }) =>
	checkpointedReviewState({
		kickoff: "Review pull request #7.",
		model: () => "review-model",
		prior: store.current,
		save: (checkpoint) => {
			store.current = decodeReviewCheckpoint(encodeReviewCheckpoint(checkpoint))
		},
	})

describe("checkpointedReviewState", () => {
	it("hands a reset attempt's findings to the next one, and keeps every attempt's reads", () => {
		const store = { current: Option.none<ReviewCheckpoint>() }
		const first = attempt(store)
		first.coverage.observe("pr_changed_files", listing)
		first.coverage.observe("pr_file_diff", diffs("src/a.ts"))
		assert.strictEqual(first.ledger.record(finding(1, "Empty list")), "recorded")
		first.childFindings.observe(CHILD_ANSWER)
		first.childFindings.addHunted([finding(20, "Refuted by the check"), finding(30, "Held")])
		first.childFindings.settleHunted([finding(30, "Held")])

		const second = attempt(store)
		assert.deepEqual(
			Arr.map(second.ledger.findings(), (saved) => saved.title),
			["Empty list"],
		)
		assert.deepEqual(
			Arr.map(second.childFindings.all(), (child) => child.title),
			["Off by one"],
		)
		assert.deepEqual(
			Arr.map(second.childFindings.hunted(), (hunted) => hunted.title),
			["Held"],
		)
		// The new attempt has not seen a diff yet, so it still owes every file.
		second.coverage.observe("pr_changed_files", listing)
		assert.deepEqual(second.coverage.unread(), ["src/a.ts", "src/b.ts", "src/c.ts"])
		second.coverage.observe("pr_file_diff", diffs("src/b.ts"))
		// A finding the first attempt saved is a repeat, not a second copy.
		assert.strictEqual(second.ledger.record(finding(1, "Empty list")), "repeat")

		const saved = Option.getOrThrow(store.current)
		assert.deepEqual(saved.read, ["src/a.ts", "src/b.ts"])
		assert.deepEqual(saved.due, ["src/a.ts", "src/b.ts", "src/c.ts"])
		assert.strictEqual(saved.model, "review-model")
	})
})

describe("fileAbandonedReview", () => {
	const checkpoint: ReviewCheckpoint = {
		saved: [finding(1, "Empty list")],
		children: [],
		due: ["src/a.ts", "src/b.ts", "src/c.ts"],
		read: ["src/a.ts"],
		model: "review-model",
	}

	it.effect("answers false when the filing fails, so the review is failed as before", () =>
		Effect.gen(function* () {
			const result = yield* fileAbandonedReview({
				checkpoint: Option.some(checkpoint),
				submit: () => Effect.fail("database unavailable"),
			})
			assert.isFalse(result)
		}),
	)
})
