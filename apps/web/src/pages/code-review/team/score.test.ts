import { CodeReviewTeamMember } from "@maple/domain/http"
import { describe, expect, test } from "vitest"
import { teamScores } from "./score"
import { member } from "./team-member.fixture"
import { Number as Num } from "effect"

/**
 * Someone with `pullRequests` merged pull requests and every rate at `quality` (0-1): that share of
 * findings fixed, merges shipped clean, first tries green, and the rest as reruns and critical findings.
 */
const steady = (login: string, pullRequests: number, quality: number, mergeSeconds = 3_600) => {
	const findings = pullRequests * 2
	const runs = pullRequests * 3
	return member(login, {
		pullRequests,
		mergedPullRequests: pullRequests,
		medianMergeSeconds: mergeSeconds,
		findings,
		criticalFindings: Num.round(pullRequests * (1 - quality), 0),
		resolvedFindings: Num.round(findings * quality, 0),
		openAtMergeFindings: findings - Num.round(findings * quality, 0),
		shippedClean: Num.round(pullRequests * quality, 0),
		shippedRegressed: pullRequests - Num.round(pullRequests * quality, 0),
		ciRuns: runs,
		firstTryRuns: runs,
		firstTryGreen: Num.round(runs * quality, 0),
		reruns: Num.round(runs * (1 - quality), 0),
	})
}

/** NaN when missing, so any comparison against it fails. */
const scoreOf = (members: ReadonlyArray<CodeReviewTeamMember>, login: string) =>
	teamScores(members).get(login)?.score ?? Number.NaN

/** A realistic team around the people under test, so no one person sets the team's rates. */
const team = [steady("ada", 14, 0.85), steady("lin", 9, 0.75, 7_200), steady("kai", 11, 0.8, 5_400)]

describe("teamScores", () => {
	test("splitting the same work into more pull requests gains no more than the volume share", () => {
		// Same findings, regressions and CI runs, cut into four times as many pull requests.
		const whole = steady("whole", 10, 0.8)
		const split = new CodeReviewTeamMember({
			...whole,
			login: "split",
			pullRequests: 40,
			mergedPullRequests: 40,
			shippedClean: whole.shippedClean + 30,
		})
		// In the counts a split reads the same as more work: volume rises to four times the team
		// median, and the per pull request rates thin out. Without PR size that is the price.
		const members = [...team, whole, split]
		expect(scoreOf(members, "split") - scoreOf(members, "whole")).toBeLessThan(14)
	})

	const base = steady("base", 12, 0.7)
	test.each<[string, Partial<CodeReviewTeamMember>]>([
		[
			"fix rate",
			{
				resolvedFindings: base.resolvedFindings + 4,
				openAtMergeFindings: base.openAtMergeFindings - 4,
			},
		],
		["critical findings", { criticalFindings: 0 }],
		["first-try green", { firstTryGreen: base.firstTryRuns }],
	])("better %s raises the quality", (_column, change) => {
		const before = teamScores([...team, base]).get("base")?.quality ?? Number.NaN
		const improved = new CodeReviewTeamMember({ ...base, ...change })
		expect(teamScores([...team, improved]).get("base")?.quality).toBeGreaterThan(before)
	})

	test.each<[string, Partial<CodeReviewTeamMember>]>([
		// Judged per deploy and service, so a quiet service reads clean whoever ships to it.
		[
			"shipped clean",
			{ shippedClean: base.shippedClean + 2, shippedRegressed: base.shippedRegressed - 2 },
		],
		["reruns", { reruns: 0 }],
		["merge time", { medianMergeSeconds: 600 }],
	])("%s is shown but leaves the quality alone", (_column, change) => {
		const before = teamScores([...team, base]).get("base")?.quality
		const changed = new CodeReviewTeamMember({ ...base, ...change })
		expect(teamScores([...team, changed]).get("base")?.quality).toBe(before)
	})
})
