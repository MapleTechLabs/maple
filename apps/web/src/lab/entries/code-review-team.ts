// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor, sin } from "@maple/math"
import { githubAuditCategoryStates } from "@maple/domain/github-audit"
import {
	CodeReviewTeam,
	GithubIntegrationStatus,
	GithubRepoSummary,
	VcsRepositoryId,
} from "@maple/domain/http"
import { Number as Num, DateTime, Array as Arr, Schema, String as Str } from "effect"
import { defineNativePage } from "../../island"
import { teamPageSpec } from "../../pages/code-review/team"
import { teamIslandFixturePage } from "../../pages/code-review/team/fixtures"
import { failure } from "../../pages/code-review/analytics/states"
import { NOW } from "../../pages/code-review/fixture-data"
import type { TeamAnswers } from "../../pages/code-review/team/states"
import { teamOf } from "../../pages/code-review/team/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-team?item=<state>`: the Code Review Team tab (Effect UI) over a month of a
// seven-person fixture team, inside the real shell: ranked, everyone, ranked by fix rate, the
// on-ramp, loading and failing.

const DAY = 86_400_000
const HOUR_MS = 3_600_000

const member = (
	login: string,
	counts: Readonly<{
		prs: number
		merged: number
		mergeHours: number | null
		findings: number
		critical: number
		resolved: number
		openAtMerge: number
		clean: number
		regressed: number
		ci: number
		firstTry: number
		green: number
		reruns: number
		cancelled: number
		runnerHours: number
	}>,
) => ({
	login,
	pullRequests: counts.prs,
	mergedPullRequests: counts.merged,
	medianMergeSeconds: counts.mergeHours === null ? null : Num.multiply(counts.mergeHours, 3_600),
	findings: counts.findings,
	criticalFindings: counts.critical,
	resolvedFindings: counts.resolved,
	openAtMergeFindings: counts.openAtMerge,
	shippedClean: counts.clean,
	shippedRegressed: counts.regressed,
	ciRuns: counts.ci,
	firstTryRuns: counts.firstTry,
	firstTryGreen: counts.green,
	reruns: counts.reruns,
	cancelledRuns: counts.cancelled,
	runnerMs: Num.multiply(counts.runnerHours, HOUR_MS),
})

const REPOSITORIES = ["acme/web", "acme/api", "acme/ingest", "acme/infra"] as const
/** How often each person shows up on a weekday, out of 1. */
const CADENCE = [
	["acme-ada", 0.8],
	["acme-jonas", 0.55],
	["acme-mei", 0.2],
	["acme-priya", 0.45],
	["acme-sam", 0.1],
	["acme-tomas", 0.3],
] as const

/** A year of the calendar, seeded so every load draws the same one; weekends stay quiet. */
const activityAt = (nowMs: number) => {
	let seed = 7
	const next = () => {
		seed = Num.remainder(Num.multiply(seed, 16_807), 2_147_483_647)
		return Num.divideUnsafe(seed, 2_147_483_647)
	}
	return Arr.flatMap(
		Array.from({ length: 365 }, (_, index) => index),
		(index) => {
			const at = Num.subtract(nowMs, Num.multiply(Num.subtract(364, index), DAY))
			// Busy and quiet stretches, like a real year: a release push, a summer lull.
			const season = Num.sum(0.55, Num.multiply(0.45, sin(Num.divideUnsafe(index, 38))))
			const day = Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(at)))
			const weekday = DateTime.toDateUtc(DateTime.makeUnsafe(at)).getUTCDay()
			const busy = Num.multiply(weekday === 0 || weekday === 6 ? 0.15 : 1, season)
			return Arr.flatMap(CADENCE, ([login, cadence]) =>
				next() < Num.multiply(cadence, busy)
					? [
							{
								day,
								login,
								repository:
									REPOSITORIES[floor(Num.multiply(next(), REPOSITORIES.length))] ??
									"acme/web",
								opened: Num.sum(1, floor(Num.multiply(next(), 3))),
								merged: floor(Num.multiply(next(), 3)),
							},
						]
					: [],
			)
		},
	)
}

// Logins no GitHub account holds, so the avatars fall back to initials.
const teamAt = (nowMs: number) =>
	Schema.decodeSync(CodeReviewTeam)({
		startTime: Num.subtract(nowMs, Num.multiply(30, DAY)),
		endTime: nowMs,
		activityStartTime: Num.subtract(nowMs, Num.multiply(365, DAY)),
		totals: {
			pullRequests: 101,
			mergedPullRequests: 88,
			medianMergeSeconds: Num.multiply(4.5, 3_600),
			medianFirstReviewSeconds: 250,
			defaultBranchRuns: 640,
			defaultBranchFailed: 22,
			runnerMs: Num.multiply(396, HOUR_MS),
			p95QueueMs: 48_000,
		},
		members: [
			member("acme-ada", {
				prs: 46,
				merged: 41,
				mergeHours: 3.1,
				findings: 88,
				critical: 6,
				resolved: 61,
				openAtMerge: 9,
				clean: 30,
				regressed: 1,
				ci: 1_240,
				firstTry: 860,
				green: 790,
				reruns: 14,
				cancelled: 330,
				runnerHours: 210,
			}),
			member("acme-jonas", {
				prs: 22,
				merged: 18,
				mergeHours: 7.8,
				findings: 40,
				critical: 5,
				resolved: 22,
				openAtMerge: 10,
				clean: 12,
				regressed: 2,
				ci: 520,
				firstTry: 380,
				green: 322,
				reruns: 9,
				cancelled: 120,
				runnerHours: 80,
			}),
			member("acme-leo", {
				prs: 0,
				merged: 0,
				mergeHours: null,
				findings: 0,
				critical: 0,
				resolved: 0,
				openAtMerge: 0,
				clean: 0,
				regressed: 0,
				ci: 120,
				firstTry: 90,
				green: 81,
				reruns: 2,
				cancelled: 20,
				runnerHours: 12,
			}),
			member("acme-mei", {
				prs: 6,
				merged: 6,
				mergeHours: 4.2,
				findings: 5,
				critical: 0,
				resolved: 4,
				openAtMerge: 0,
				clean: 5,
				regressed: 0,
				ci: 90,
				firstTry: 70,
				green: 66,
				reruns: 0,
				cancelled: 15,
				runnerHours: 9,
			}),
			member("acme-priya", {
				prs: 15,
				merged: 14,
				mergeHours: 1.6,
				findings: 18,
				critical: 1,
				resolved: 15,
				openAtMerge: 1,
				clean: 11,
				regressed: 0,
				ci: 300,
				firstTry: 220,
				green: 214,
				reruns: 1,
				cancelled: 70,
				runnerHours: 40,
			}),
			member("acme-sam", {
				prs: 3,
				merged: 2,
				mergeHours: 50,
				findings: 6,
				critical: 1,
				resolved: 2,
				openAtMerge: 2,
				clean: 1,
				regressed: 0,
				ci: 40,
				firstTry: 30,
				green: 24,
				reruns: 3,
				cancelled: 8,
				runnerHours: 4,
			}),
			member("acme-tomas", {
				prs: 9,
				merged: 7,
				mergeHours: 26,
				findings: 30,
				critical: 4,
				resolved: 9,
				openAtMerge: 8,
				clean: 4,
				regressed: 1,
				ci: 260,
				firstTry: 180,
				green: 141,
				reruns: 12,
				cancelled: 50,
				runnerHours: 35,
			}),
		],
		activity: activityAt(nowMs),
	})

/** The installation's repositories, so the activity lists link the fixture's repositories. */
const githubStatus = new GithubIntegrationStatus({
	connected: true,
	state: "connected",
	accountLogin: "acme",
	accountType: null,
	repositorySelection: null,
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: githubAuditCategoryStates({}),
	repositoryDiscovery: null,
	repositories: Arr.map(
		REPOSITORIES,
		(fullName, index) =>
			new GithubRepoSummary({
				id: Schema.decodeSync(VcsRepositoryId)(`00000000-0000-4000-8000-00000000000${index}`),
				fullName,
				htmlUrl: `https://github.com/${fullName}`,
				isPrivate: true,
				status: "active",
				syncStatus: "ready",
				lastSyncedAt: null,
				lastSyncError: null,
				trackedBranch: null,
				branches: [],
				prReviewEnabled: true,
				pullRequestsOpened7d: 0,
			}),
	),
})

const ITEMS = ["ranked", "everyone", "fix-rate", "no-team", "loading", "error"] as const

const github = { ok: githubStatus } as const
const team = { ok: teamAt(NOW) } as const

const answersOf = (item: (typeof ITEMS)[number]): TeamAnswers => {
	switch (item) {
		case "ranked":
			return { github, team }
		case "everyone":
			return { github, team, search: { ranked: false } }
		case "fix-rate":
			return { github, team, search: { sort: "fixRate" } }
		case "no-team":
			return { github, team: { ok: teamOf([], { runnerMs: 0, activity: [] }) } }
		case "loading":
			return { github }
		case "error":
			return { github, team: { failed: failure } }
	}
}

export const lab = nativeShellLab("Code review team", {
	path: "/lab/code-review-team",
	items: ITEMS,
	route: AppRoute.CodeReviewTeam({ search: {} }),
	orgId: "org_lab_team",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("CodeReviewTeam", teamIslandFixturePage(answers), {
			...teamPageSpec,
			props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
		})
	},
})
