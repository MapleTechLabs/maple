/**
 * What a review pass has read. Fed the real renderers' answers, since the tracker reads them back.
 */
import type { PullRequestFile } from "@maple/domain/http"
import { renderFollowUp } from "@maple/backend-pr-review/findings"
import { assert, describe, it } from "vitest"
import { renderChangedFiles } from "../../mcp/tools/pull-request"
import { makeReviewCoverage } from "./coverage"
import { Array as Arr } from "effect"

const file = (path: string): PullRequestFile => ({
	path,
	previousPath: null,
	status: "modified",
	additions: 1,
	deletions: 0,
	patch: "@@ -1 +1 @@\n+x",
})

const FILES = [file("src/a.ts"), file("src/b.ts"), file("src/a.test.ts"), file("docs/a.md")]
const listing = Arr.getUnsafe(renderChangedFiles("octo/shop", 7, FILES).content, 0).text

describe("makeReviewCoverage", () => {
	it.each(["defect", "approval"] as const)(
		"owes a %s recheck every file, whatever changed since",
		(recheck) => {
			const coverage = makeReviewCoverage(
				Arr.join(
					[
						"Review pull request #7.",
						...renderFollowUp({
							previousSha: "abcdef1234",
							changes: { paths: ["src/b.ts"], rewritten: false },
							open: [],
							recheck,
						}),
					],
					"\n",
				),
			)
			coverage.observe("pr_changed_files", listing)
			assert.lengthOf(coverage.unread(), 3)
			assert.isTrue(coverage.wholeDiff())
		},
	)

	it("owes the pass a file only a bug hunter read, though it is not unread", () => {
		const coverage = makeReviewCoverage("Review pull request #7.")
		coverage.observe(
			"pr_changed_files",
			Arr.join(
				["- src/a.ts · modified · +1/-0 · source", "- src/b.ts · modified · +1/-0 · source"],
				"\n",
			),
		)
		coverage.observeHunted(["src/a.ts"])
		assert.deepEqual(coverage.unread(), ["src/b.ts"])
		assert.deepEqual(coverage.unreadByPass(), ["src/a.ts", "src/b.ts"])
		assert.deepEqual(coverage.progress().read, [])
	})
})
