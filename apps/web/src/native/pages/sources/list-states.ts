/** The sources list's states, as the baselines and the native parity test both build them. */
import type { V2Source, V2SourceUsageSummary } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { SourceId } from "@maple/primitives"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { BILLING, CHECKOUT, DEFAULT_SOURCE, SOURCES, SOURCES_SUMMARY } from "./fixture-data"

export type ListAnswers = Readonly<{
	/** `undefined` never answers (the page still loading). */
	list?: Readonly<{ ok: ReadonlyArray<V2Source> }> | Readonly<{ failed: LoadFailure }>
	usage?: Readonly<{ ok: V2SourceUsageSummary }> | Readonly<{ failed: LoadFailure }>
	/** The viewer's grants under a session; `undefined` holds every permission. */
	grants?: ReadonlyArray<Policy.Permission>
	q?: string | undefined
	resuming?: SourceId
}>

const FAILURE = toLoadFailure(new Error("The API is down"))

export const LIST_STATES: ReadonlyArray<readonly [string, ListAnswers]> = [
	["loading", {}],
	["failed", { list: { failed: FAILURE } }],
	["empty", { list: { ok: [DEFAULT_SOURCE] } }],
	["empty-member", { list: { ok: [DEFAULT_SOURCE] }, grants: [] }],
	["one-source", { list: { ok: [DEFAULT_SOURCE, CHECKOUT] }, usage: { ok: SOURCES_SUMMARY } }],
	["volumes-loading", { list: { ok: SOURCES } }],
	["loaded", { list: { ok: SOURCES }, usage: { ok: SOURCES_SUMMARY } }],
	["volumes-failed", { list: { ok: SOURCES }, usage: { failed: FAILURE } }],
	["member", { list: { ok: SOURCES }, usage: { ok: SOURCES_SUMMARY }, grants: [] }],
	["search", { list: { ok: SOURCES }, usage: { ok: SOURCES_SUMMARY }, q: "prometheus" }],
	["search-none", { list: { ok: SOURCES }, usage: { ok: SOURCES_SUMMARY }, q: "nothing like this" }],
	["resuming", { list: { ok: SOURCES }, usage: { ok: SOURCES_SUMMARY }, resuming: BILLING.id }],
]
