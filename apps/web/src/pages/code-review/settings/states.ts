/** The Settings tab's states, as answers and steps both page versions are drawn from. */
import {
	GithubIntegrationStatus,
	GithubPrReviewConfigResponse,
	GithubPrReviewSettingsResponse,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Schema } from "effect"
import { failure } from "../analytics/states"
import { GITHUB_ACTIVE, GITHUB_NOT_CONNECTED, githubStatusOf } from "../fixture-data"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type SettingsAnswers = Readonly<{
	/** The settings read; absent keeps it loading. */
	settings?: Answer<GithubPrReviewSettingsResponse> | undefined
	/** The GitHub status read; absent keeps it loading. */
	github?: Answer<GithubIntegrationStatus> | undefined
	/** The viewer's grants; every permission when absent (self-hosted). */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	/** A model was picked and its save has not answered. */
	isSavingModel?: boolean | undefined
	/** Edits to the default rules' text fields. */
	defaultsEdit?: Readonly<{ instructions?: string; dailyLimit?: string }> | undefined
	/** Save was clicked on the default rules: still in flight, or failed. */
	defaultsSave?: "saving" | "failed" | undefined
	/** The repository (by index in the status) whose switch is in flight. */
	busyRepo?: number | undefined
	repoSearch?: string | undefined
	repoFilter?: "all" | "reviewed" | "off" | undefined
	/** The opportunity card's bulk save: still in flight, or failed. */
	opportunity?: "saving" | "failed" | undefined
	/** The org has no card on file (`trial`) or no plan. */
	aiCardGate?: "trial" | "no_plan" | undefined
	/** The repository (by index) whose rules dialog is open, and its config read (absent: loading). */
	configure?:
		| Readonly<{ repo: number; config?: Answer<GithubPrReviewConfigResponse> | undefined }>
		| undefined
}>

export const SETTINGS = Schema.decodeSync(GithubPrReviewSettingsResponse)({
	settings: {
		model: "openai/gpt-6-luna",
		defaults: { instructions: "Check OrgId on every query.", dailyLimit: 40, reviewDrafts: true },
	},
})

/** No settings saved: the Maple default model, built-in rules. */
export const EMPTY_SETTINGS = Schema.decodeSync(GithubPrReviewSettingsResponse)({ settings: {} })

/** `githubStatusOf` with the given repositories made public. */
const withPublic = (status: GithubIntegrationStatus, publicIndexes: ReadonlyArray<number>) =>
	Schema.decodeSync(GithubIntegrationStatus)({
		...Schema.encodeSync(GithubIntegrationStatus)(status),
		repositories: Arr.map(
			Schema.encodeSync(GithubIntegrationStatus)(status).repositories,
			(repo, index) => ({
				...repo,
				isPrivate: !publicIndexes.includes(index),
			}),
		),
	})

export const STATUS = withPublic(
	githubStatusOf([
		{ name: "checkout", reviewed: true },
		{ name: "payments", reviewed: true },
		{ name: "docs", reviewed: false },
	]),
	[0],
)

/** Past the search threshold, so the list has its toolbar. */
export const MANY = githubStatusOf(
	Arr.map(
		["api", "billing", "checkout", "docs", "infra", "ingest", "mobile", "payments", "web"],
		(name, index) => ({
			name,
			reviewed: Num.remainder(index, 3) === 0,
		}),
	),
)

const NOT_CONNECTED = GITHUB_NOT_CONNECTED

export const REPO_CONFIG = Schema.decodeSync(GithubPrReviewConfigResponse)({
	config: { instructions: "Payments code: check idempotency keys.", minInlineSeverity: "critical" },
})

const MEMBER = Policy.grantsOf(["org:member"])
const ENGINEER = Policy.grantsOf(["org:engineer"])

const settings = { ok: SETTINGS } as const
const loaded = { settings, github: { ok: STATUS } } as const

export const SETTINGS_STATES: ReadonlyArray<readonly [string, SettingsAnswers]> = [
	["loading", {}],
	["error", { settings: { failed: failure } }],
	["repositories-loading", { settings }],
	["repositories-error", { settings, github: { failed: failure } }],
	["not-connected", { settings, github: { ok: NOT_CONNECTED } }],
	["no-repositories", { settings, github: { ok: githubStatusOf([]) } }],
	["loaded", loaded],
	["built-in", { settings: { ok: EMPTY_SETTINGS }, github: { ok: STATUS } }],
	["member", { ...loaded, grants: MEMBER }],
	["engineer", { ...loaded, grants: ENGINEER }],
	[
		"engineer-approval-on",
		{
			settings: {
				ok: Schema.decodeSync(GithubPrReviewSettingsResponse)({
					settings: { defaults: { autoApprove: true } },
				}),
			},
			github: { ok: STATUS },
			grants: ENGINEER,
		},
	],
	["saving-model", { ...loaded, isSavingModel: true }],
	["defaults-dirty", { ...loaded, defaultsEdit: { instructions: "Be terse." } }],
	["defaults-invalid", { ...loaded, defaultsEdit: { dailyLimit: "9999" } }],
	["defaults-saving", { ...loaded, defaultsEdit: { instructions: "Be terse." }, defaultsSave: "saving" }],
	["defaults-failed", { ...loaded, defaultsEdit: { instructions: "Be terse." }, defaultsSave: "failed" }],
	["repo-busy", { ...loaded, busyRepo: 2 }],
	["opportunity", { settings, github: { ok: GITHUB_ACTIVE } }],
	["opportunity-trial", { settings, github: { ok: GITHUB_ACTIVE }, aiCardGate: "trial" }],
	["opportunity-saving", { settings, github: { ok: GITHUB_ACTIVE }, opportunity: "saving" }],
	["opportunity-failed", { settings, github: { ok: GITHUB_ACTIVE }, opportunity: "failed" }],
	["opportunity-member", { settings, github: { ok: GITHUB_ACTIVE }, grants: MEMBER }],
	["many-repositories", { settings, github: { ok: MANY } }],
	["repositories-reviewed", { settings, github: { ok: MANY }, repoFilter: "reviewed" }],
	["repositories-no-match", { settings, github: { ok: MANY }, repoSearch: "zzz" }],
	["repo-dialog-loading", { ...loaded, configure: { repo: 1 } }],
	["repo-dialog", { ...loaded, configure: { repo: 1, config: { ok: REPO_CONFIG } } }],
	["repo-dialog-public", { ...loaded, configure: { repo: 0, config: { ok: REPO_CONFIG } } }],
	["repo-dialog-error", { ...loaded, configure: { repo: 1, config: { failed: failure } } }],
	[
		"repo-dialog-member",
		{ ...loaded, grants: MEMBER, configure: { repo: 1, config: { ok: REPO_CONFIG } } },
	],
]
