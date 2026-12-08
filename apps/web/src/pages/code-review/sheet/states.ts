/** The review sheet's states, as answers both sheet versions are drawn from. */
import type { CodeReviewCiRunsResponse, CodeReviewDetail } from "@maple/domain/http"
import type { Answer } from "../analytics/states"
import { failure } from "../analytics/states"
import { DETAIL, FAILED, MORE_RUNS, NO_RUNS, RUNS, SKIPPED } from "./fixture-data"

export type SheetAnswers = Readonly<{
	/** The review's read; absent keeps it loading. */
	detail?: Answer<CodeReviewDetail> | undefined
	/** The pull request's CI runs; absent keeps them loading. */
	runs?: Answer<CodeReviewCiRunsResponse> | undefined
	/** The host tab's time preset, which the sheet's links keep. */
	timePreset?: string | undefined
}>

const detail = { ok: DETAIL } as const

export const SHEET_STATES: ReadonlyArray<readonly [string, SheetAnswers]> = [
	["loading", {}],
	["error", { detail: { failed: failure } }],
	["loaded", { detail, runs: { ok: RUNS } }],
	["runs-loading", { detail }],
	["runs-error", { detail, runs: { failed: failure } }],
	["runs-empty", { detail, runs: { ok: NO_RUNS } }],
	["runs-more", { detail, runs: { ok: MORE_RUNS }, timePreset: "6mo" }],
	["skipped", { detail: { ok: SKIPPED }, runs: { ok: NO_RUNS } }],
	["failed", { detail: { ok: FAILED }, runs: { ok: RUNS } }],
]
