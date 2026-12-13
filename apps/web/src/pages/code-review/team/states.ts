/** The Team tab's states, as answers both page versions are drawn from. */
import { CodeReviewTeam, type GithubIntegrationStatus } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, DateTime, Array as Arr, Schema, String as Str } from "effect"
import type { CodeReviewTeamSearch } from "../../../route/search"
import { failure } from "../analytics/states"
import { GITHUB, NOW, PAYMENTS } from "../fixture-data"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type TeamAnswers = Readonly<{
	search?: typeof CodeReviewTeamSearch.Type | undefined
	github?: Answer<GithubIntegrationStatus> | undefined
	/** The page's read; absent keeps it loading. */
	team?: Answer<CodeReviewTeam> | undefined
}>

const DAY = 86_400_000

const member = (login: string, pullRequests: number, counts: Record<string, number> = {}) => ({
	login,
	pullRequests,
	mergedPullRequests: Num.ReducerMax.combine(0, Num.decrement(pullRequests)),
	medianMergeSeconds: pullRequests === 0 ? null : Num.multiply(3_600, Num.increment(pullRequests)),
	findings: Num.multiply(pullRequests, 2),
	criticalFindings: Num.remainder(pullRequests, 3),
	resolvedFindings: Num.sum(pullRequests, 2),
	openAtMergeFindings: 1,
	shippedClean: pullRequests,
	shippedRegressed: Num.remainder(pullRequests, 2),
	ciRuns: Num.sum(20, pullRequests),
	firstTryRuns: 16,
	firstTryGreen: Num.sum(10, Num.remainder(pullRequests, 6)),
	reruns: 2,
	cancelledRuns: 1,
	runnerMs: Num.sum(5_400_000, Num.multiply(pullRequests, 600_000)),
	...counts,
})

const dayOf = (daysAgo: number) =>
	Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(daysAgo, DAY)))))

const ACTIVITY = [
	{ day: dayOf(2), login: "ada-l", repository: "acme-shop/checkout", opened: 3, merged: 2 },
	{ day: dayOf(2), login: "grace-h", repository: "acme-shop/payments", opened: 1, merged: 0 },
	{ day: dayOf(9), login: "grace-h", repository: "acme-shop/checkout", opened: 2, merged: 2 },
	{ day: dayOf(40), login: "linus-t", repository: "acme-shop/docs", opened: 1, merged: 1 },
	{ day: dayOf(120), login: "ada-l", repository: "acme-shop/payments", opened: 4, merged: 3 },
	{
		day: dayOf(200),
		login: "ada-l",
		repository: "00000c01-0000-4000-8000-000000000002",
		opened: 1,
		merged: 0,
	},
]

export const teamOf = (
	members: ReadonlyArray<ReturnType<typeof member>>,
	options: Readonly<{ runnerMs?: number; activity?: ReadonlyArray<Record<string, unknown>> }> = {},
) =>
	Schema.decodeUnknownSync(CodeReviewTeam)({
		startTime: Num.subtract(NOW, Num.multiply(30, DAY)),
		endTime: NOW,
		activityStartTime: Num.subtract(NOW, Num.multiply(365, DAY)),
		totals: {
			pullRequests: Arr.reduce(members, 0, (sum, row) => Num.sum(sum, row.pullRequests)),
			mergedPullRequests: Arr.reduce(members, 0, (sum, row) => Num.sum(sum, row.mergedPullRequests)),
			medianMergeSeconds: members.length === 0 ? null : 7_200,
			medianFirstReviewSeconds: members.length === 0 ? null : 240,
			defaultBranchRuns: 40,
			defaultBranchFailed: 3,
			runnerMs: options.runnerMs ?? 86_400_000,
			p95QueueMs: 30_000,
		},
		members,
		activity: options.activity ?? ACTIVITY,
	})

export const TEAM = teamOf([
	member("ada-l", 12),
	member("grace-h", 8),
	member("linus-t", 6, { openAtMergeFindings: 4 }),
	member("zoe-q", 2),
	// CI runs and no reviewed pull request: drawn as a plain label.
	member("ci-only", 0, { resolvedFindings: 0, openAtMergeFindings: 0, shippedClean: 0 }),
])

const github = { ok: GITHUB } as const
const loaded = { github, team: { ok: TEAM } } as const

export const TEAM_STATES: ReadonlyArray<readonly [string, TeamAnswers]> = [
	["loading", {}],
	["loading-scorecard", { search: { ranked: false } }],
	["error", { github, team: { failed: failure } }],
	["no-team", { github, team: { ok: teamOf([], { runnerMs: 0, activity: [] }) } }],
	["empty-window", { github, team: { ok: teamOf([], { activity: [] }) } }],
	["empty-filtered", { github, search: { repo: PAYMENTS }, team: { ok: teamOf([]) } }],
	["loaded", loaded],
	["ranked-fix-rate", { ...loaded, search: { sort: "fixRate" } }],
	["ranked-nobody", { github, team: { ok: teamOf([member("zoe-q", 2), member("ivy-p", 3)]) } }],
	["scorecard", { ...loaded, search: { ranked: false } }],
	["scorecard-merge-time", { ...loaded, search: { ranked: false, sort: "mergeTime" } }],
	["scorecard-person", { ...loaded, search: { ranked: false, sort: "person" } }],
	["no-activity", { github, team: { ok: teamOf([member("ada-l", 12)], { activity: [] }) } }],
	["filtered", { ...loaded, search: { repo: PAYMENTS, timePreset: "7d" } }],
	["github-failed", { ...loaded, github: { failed: failure } }],
]
