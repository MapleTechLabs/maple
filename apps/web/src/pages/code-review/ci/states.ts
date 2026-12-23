/** The CI tab's states, as answers both page versions are drawn from. */
import type {
	CodeReviewCiAnalytics,
	CodeReviewCiRunsResponse,
	GithubIntegrationStatus,
} from "@maple/domain/http"
import type { CodeReviewCiSearch } from "../../../route/search"
import { type Answer, failure } from "../analytics/states"
import { GITHUB, PAYMENTS, WINDOW } from "../fixture-data"
import {
	CI_ANALYTICS,
	CI_RUNS,
	GITHUB_NO_CI,
	MORE_CI_RUNS,
	NEXT_CI_RUNS,
	NO_CI_ANALYTICS,
	NO_CI_RUNS,
} from "./fixture-data"

export type CiAnswers = Readonly<{
	search?: typeof CodeReviewCiSearch.Type | undefined
	github?: Answer<GithubIntegrationStatus> | undefined
	/** The page's read; absent keeps it loading. */
	analytics?: Answer<CodeReviewCiAnalytics> | undefined
	/** The workflow list's read, when a workflow is picked (else the page's read serves it). */
	pipelines?: CodeReviewCiAnalytics | undefined
	/** The chart library and theme colours have loaded. */
	isChartReady?: boolean | undefined
	/** The runs list's first page; absent keeps it loading. */
	runs?: Answer<CodeReviewCiRunsResponse> | undefined
	/** "More runs" clicked once: the next page's answer, absent while it loads. */
	next?: Answer<CodeReviewCiRunsResponse> | "loading" | undefined
}>

const github = { ok: GITHUB } as const
const charted = { github, analytics: { ok: CI_ANALYTICS }, isChartReady: true } as const
const loaded = { ...charted, runs: { ok: CI_RUNS } } as const
const more = { ...charted, runs: { ok: MORE_CI_RUNS } } as const

export const CI_STATES: ReadonlyArray<readonly [string, CiAnswers]> = [
	["loading", {}],
	["error", { github, analytics: { failed: failure } }],
	["no-ci", { github: { ok: GITHUB_NO_CI }, analytics: { ok: NO_CI_ANALYTICS }, isChartReady: true }],
	["no-ci-unread", { github: { failed: failure }, analytics: { ok: NO_CI_ANALYTICS }, isChartReady: true }],
	["empty", { github, analytics: { ok: NO_CI_ANALYTICS }, isChartReady: true }],
	[
		"empty-filtered",
		{ search: { repo: PAYMENTS }, github, analytics: { ok: NO_CI_ANALYTICS }, isChartReady: true },
	],
	["charts-loading", { github, analytics: { ok: CI_ANALYTICS } }],
	["runs-loading", charted],
	["loaded", loaded],
	["runs-error", { ...charted, runs: { failed: failure } }],
	["runs-empty", { ...charted, runs: { ok: NO_CI_RUNS } }],
	[
		"runs-empty-filtered",
		{ ...charted, search: { branch: "main", result: "failure" }, runs: { ok: NO_CI_RUNS } },
	],
	[
		"filtered",
		{
			...loaded,
			search: { pipeline: "CI", branch: "retry-captures", result: "failure", timePreset: "1d" },
			pipelines: CI_ANALYTICS,
		},
	],
	["custom-range", { ...loaded, search: { startTime: WINDOW.startTime, endTime: WINDOW.endTime } }],
	["more", more],
	["more-loading", { ...more, next: "loading" }],
	["more-loaded", { ...more, next: { ok: NEXT_CI_RUNS } }],
	["more-error", { ...more, next: { failed: failure } }],
]
