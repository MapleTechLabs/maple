/** The Team tab's states, as answers both page versions are drawn from. */
import { CodeReviewTeam, type GithubIntegrationStatus } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Schema, String as Str } from "effect"
import type { CodeReviewTeamSearch } from "../../../../route/search"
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
	mergedPullRequests: Math.max(0, pullRequests - 1),
	medianMergeSeconds: pullRequests === 0 ? null : 3_600 * (pullRequests + 1),
	findings: pullRequests * 2,
	criticalFindings: pullRequests % 3,
	resolvedFindings: pullRequests + 2,
	openAtMergeFindings: 1,
	shippedClean: pullRequests,
	shippedRegressed: pullRequests % 2,
	ciRuns: 20 + pullRequests,
	firstTryRuns: 16,
	firstTryGreen: 10 + (pullRequests % 6),
	reruns: 2,
	cancelledRuns: 1,
	runnerMs: 5_400_000 + pullRequests * 600_000,
	...counts,
})

const dayOf = (daysAgo: number) => Str.slice(0, 10)(new Date(NOW - daysAgo * DAY).toISOString())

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
		startTime: NOW - 30 * DAY,
		endTime: NOW,
		activityStartTime: NOW - 365 * DAY,
		totals: {
			pullRequests: Arr.reduce(members, 0, (sum, row) => sum + row.pullRequests),
			mergedPullRequests: Arr.reduce(members, 0, (sum, row) => sum + row.mergedPullRequests),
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
