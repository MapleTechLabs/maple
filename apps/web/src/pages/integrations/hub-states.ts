/** The integrations hub's states: the parity test, the scene fixtures and the lab draw them. */
import * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { HubFilter } from "./model/catalog"
import type { Statuses } from "./model/model"
import { ABSENT, dataSource, LINEAR_CONNECTED, PROMETHEUS_TARGET } from "./fixture-data"

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

/** Each status read's answer; a missing one never answers (still loading). */
export type StatusAnswers = { readonly [K in keyof Statuses]?: Answer<StatusValue<K>> }
export type StatusValue<K extends keyof Statuses> = Statuses[K]["data"] extends infer D
	? D extends { readonly _tag: "Success"; readonly data: infer A }
		? A
		: never
	: never

export type HubAnswers = Readonly<{
	statuses: StatusAnswers
	/** The viewer's grants under a session; `undefined` holds every permission. */
	grants?: ReadonlyArray<Policy.Permission>
	/** The org's `dataSources` flag (default on). */
	hasDataSources?: boolean
	/** The org's `migrations` flag (default on). */
	hasMigrations?: boolean
	filter?: HubFilter
}>

const FAILURE = toLoadFailure(new Error("The API is down"))

const ok = <A>(value: A) => ({ ok: value })

/** Every provider answered as not connected. */
export const ALL_ABSENT: StatusAnswers = {
	cloudflare: ok(ABSENT.cloudflare),
	railway: ok(ABSENT.railway),
	vercel: ok(ABSENT.vercel),
	planetscale: ok(ABSENT.planetscale),
	planetscaleDatabases: ok(ABSENT.planetscaleDatabases),
	gcp: ok(ABSENT.gcp),
	aws: ok(ABSENT.aws),
	supabase: ok(ABSENT.supabase),
	linear: ok(ABSENT.linear),
	github: ok(ABSENT.github),
	searchConsole: ok(ABSENT.searchConsole),
	fleet: ok(ABSENT.fleet),
	chat: ok(ABSENT.chat),
	scrapeTargets: ok(ABSENT.scrapeTargets),
	dataSources: ok(ABSENT.dataSources),
}

/** Linear and one Prometheus target connected, and a ClickHouse data source. */
const connected = (status: "ok" | "error"): StatusAnswers => ({
	...ALL_ABSENT,
	linear: ok(LINEAR_CONNECTED),
	scrapeTargets: ok([PROMETHEUS_TARGET]),
	dataSources: ok([dataSource(status)]),
})

const MEMBER = Policy.grantsOf(["org:member"])

export const HUB_STATES: ReadonlyArray<readonly [string, HubAnswers]> = [
	["loading", { statuses: {} }],
	["partly-loaded", { statuses: { linear: ok(LINEAR_CONNECTED), chat: ok(ABSENT.chat) } }],
	["empty", { statuses: ALL_ABSENT }],
	["connected", { statuses: connected("ok") }],
	// `member` and `flag-off` read a session, so their settings rail is the Clerk one (rows by grant and flag);
	// the Foldkit baselines drew self-hosted mode's full rail. Their baselines were re-recorded from the
	// native page; every byte outside the rail `<aside>` matched the Foldkit HTML.
	["member", { statuses: connected("ok"), grants: MEMBER }],
	["flag-off", { statuses: connected("ok"), hasDataSources: false, hasMigrations: false }],
	["filter-query", { statuses: connected("ok"), filter: "query" }],
	["attention", { statuses: connected("error"), filter: "attention" }],
	["attention-all", { statuses: connected("error") }],
	["status-failed", { statuses: { ...connected("ok"), linear: { failed: FAILURE } } }],
	["data-sources-failed", { statuses: { ...ALL_ABSENT, dataSources: { failed: FAILURE } } }],
]
