import { describe, expect, it } from "vitest"
import { extractIssueIdsFromText, parsePullRequestUrl } from "./pull-request-ref"
import { Array as Arr, String as Str } from "effect"

const APP = "https://app.maple.dev"
const ISSUE = "3f1c8a2e-9b4d-4f7a-8c1e-2d5b6a7c8e90"

describe("parsePullRequestUrl", () => {
	it("strips a .git suffix picked up from a clone remote", () => {
		const parsed = parsePullRequestUrl("https://github.com/o/r.git/pull/9")
		expect(parsed?.repo).toBe("r")
		expect(parsed?.repoFullName).toBe("o/r")
	})
})

describe("extractIssueIdsFromText", () => {
	it("finds an issue named by explicit token", () => {
		expect(extractIssueIdsFromText(`closes maple-issue:${ISSUE}`, APP)).toEqual([ISSUE])
	})

	it("does not treat a bare issue number as a Maple reference", () => {
		// The whole reason `Fixes #123` is unsupported: it names a GitHub issue.
		expect(extractIssueIdsFromText("Fixes #123\nCloses #456", APP)).toEqual([])
	})

	it("deduplicates an issue referenced both ways and in both cases", () => {
		const body = Arr.join(
			[
				`${APP}/errors/issues/${ISSUE}`,
				`maple-issue:${Str.toUpperCase(ISSUE)}`,
				`${APP}/errors/issues/${ISSUE}`,
			],
			"\n",
		)
		expect(extractIssueIdsFromText(body, APP)).toEqual([ISSUE])
	})

	it("stops the URL match at surrounding markdown punctuation", () => {
		const body = `Fixes [the bug](${APP}/errors/issues/${ISSUE}).`
		expect(extractIssueIdsFromText(body, APP)).toEqual([ISSUE])
	})

	it("still finds the token form when the app base URL is unusable", () => {
		expect(extractIssueIdsFromText(`maple-issue:${ISSUE}`, "not-a-url")).toEqual([ISSUE])
	})
})
