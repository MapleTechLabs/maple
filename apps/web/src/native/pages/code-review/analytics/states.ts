/** The Analytics tab's states, as answers both page versions are drawn from. */
import {
	type CodeReviewAnalytics,
	type GithubIntegrationStatus,
	PrReviewPersistenceError,
} from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { CodeReviewSearch } from "../../../../route/search"
import { ANALYTICS, GITHUB, NO_ANALYTICS, PAYMENTS, WINDOW } from "../fixture-data"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type AnalyticsAnswers = Readonly<{
	search?: typeof CodeReviewSearch.Type | undefined
	github?: Answer<GithubIntegrationStatus> | undefined
	/** The page's read; absent keeps it loading. */
	analytics?: Answer<CodeReviewAnalytics> | undefined
	/** The author list's read, when an author is picked (else the page's read serves it). */
	authors?: CodeReviewAnalytics | undefined
	/** The chart library and theme colours have loaded. */
	isChartReady?: boolean | undefined
	/** Reload was clicked and its spin has not settled. */
	isReloading?: boolean | undefined
}>

export const failure = toLoadFailure(new PrReviewPersistenceError({ message: "Reviews could not be read" }))

const github = { ok: GITHUB } as const
const loaded = { github, analytics: { ok: ANALYTICS }, isChartReady: true } as const

export const ANALYTICS_STATES: ReadonlyArray<readonly [string, AnalyticsAnswers]> = [
	["loading", {}],
	["error", { github, analytics: { failed: failure } }],
	["empty", { github, analytics: { ok: NO_ANALYTICS }, isChartReady: true }],
	[
		"empty-filtered",
		{
			search: { author: "grace-h" },
			github,
			analytics: { ok: NO_ANALYTICS },
			authors: ANALYTICS,
			isChartReady: true,
		},
	],
	["charts-loading", { github, analytics: { ok: ANALYTICS } }],
	["loaded", loaded],
	["filtered", { ...loaded, search: { repo: PAYMENTS, author: "zoe-q" }, authors: ANALYTICS }],
	["custom-range", { ...loaded, search: { startTime: WINDOW.startTime, endTime: WINDOW.endTime } }],
	["preset", { ...loaded, search: { timePreset: "7d" } }],
	["reloading", { ...loaded, isReloading: true }],
	["github-failed", { ...loaded, github: { failed: failure } }],
]
