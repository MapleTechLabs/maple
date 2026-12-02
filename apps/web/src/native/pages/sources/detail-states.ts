/** `/sources/$sourceId`'s states: the parity test, the scene fixtures and the lab draw them. */
import type { V2RetentionPolicy, V2Source, V2SourceUsage } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { SourceTab } from "../../../route/search"
import type { StatusAnswers } from "../integrations/hub-states"
import { awsStatus, RECEIVING } from "../integrations/providers/aws-states"
import { CF_LIVE } from "../integrations/providers/cloudflare-fixtures-data"
import { TARGETS } from "../integrations/providers/prometheus-states"
import {
	AWS,
	CLOUDFLARE,
	DEFAULT_SOURCE,
	DETAIL_SOURCES,
	EMPTY_USAGE,
	EXPIRED,
	GITHUB,
	KUBERNETES,
	OWN_WAREHOUSE,
	PAUSED,
	PROMETHEUS,
	REFUSED,
	RETENTION,
	RULED,
	SOURCE_USAGE,
} from "./detail-fixture-data"

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export type DetailAnswers = Readonly<{
	/** The source the route names; `null` names an id that does not decode. */
	source: V2Source | null
	tab?: SourceTab
	/** The list's answer; `undefined` never answers. Defaults to every fixture source. */
	list?: Answer<ReadonlyArray<V2Source>> | "pending"
	/** The viewer's grants under a session; `undefined` holds every permission. */
	grants?: ReadonlyArray<Policy.Permission>
	usage?: Answer<V2SourceUsage>
	retention?: Answer<V2RetentionPolicy>
	/** The token a roll just returned, shown above the tab. */
	rolled?: string
	/** The integration's status reads, for an integration source. */
	statuses?: StatusAnswers
	/** A dialog settled open. */
	dialog?: "roll" | "delete"
	/** The settings form's name, edited. */
	editedName?: string
	/** A write in flight. */
	busy?: "pause" | "resume" | "roll" | "delete"
	/** The org is in the profiling rollout. */
	profiling?: boolean
}>

const FAILURE = toLoadFailure(new Error("The API is down"))
const MEMBER: ReadonlyArray<Policy.Permission> = ["telemetry:read"]
const SOURCE_MANAGER: ReadonlyArray<Policy.Permission> = ["telemetry:read", "sources:manage"]
const usage = { ok: SOURCE_USAGE } as const

export const DETAIL_STATES: ReadonlyArray<readonly [string, DetailAnswers]> = [
	["not-found", { source: null }],
	["loading", { source: RULED, list: "pending" }],
	["failed", { source: RULED, list: { failed: FAILURE } }],
	["missing", { source: RULED, list: { ok: [DEFAULT_SOURCE] } }],
	["overview", { source: RULED, usage }],
	["overview-usage-loading", { source: RULED }],
	["overview-usage-failed", { source: RULED, usage: { failed: FAILURE } }],
	["overview-usage-empty", { source: RULED, usage: { ok: EMPTY_USAGE } }],
	["overview-no-rules", { source: KUBERNETES, usage }],
	["overview-paused", { source: PAUSED, usage }],
	["overview-expired", { source: EXPIRED, usage }],
	["overview-refused", { source: REFUSED, usage }],
	["overview-member", { source: RULED, usage, grants: MEMBER }],
	["overview-default", { source: DEFAULT_SOURCE, usage }],
	["overview-busy-pause", { source: RULED, usage, busy: "pause" }],
	["overview-integration", { source: CLOUDFLARE, usage, statuses: { cloudflare: { ok: CF_LIVE } } }],
	["overview-integration-member", { source: CLOUDFLARE, usage, grants: MEMBER }],
	["overview-github-paused", { source: GITHUB, usage }],
	["setup", { source: RULED, tab: "setup" }],
	["setup-kubernetes", { source: KUBERNETES, tab: "setup" }],
	["setup-default", { source: DEFAULT_SOURCE, tab: "setup" }],
	["setup-rolled", { source: RULED, tab: "setup", rolled: "maple_src_Q7xZa_new0secret0token" }],
	["roll-open", { source: RULED, tab: "setup", dialog: "roll" }],
	["settings", { source: RULED, tab: "settings" }],
	["settings-retention", { source: RULED, tab: "settings", retention: { ok: RETENTION } }],
	["settings-retention-failed", { source: RULED, tab: "settings", retention: { failed: FAILURE } }],
	["settings-own-warehouse", { source: RULED, tab: "settings", retention: { ok: OWN_WAREHOUSE } }],
	[
		"settings-retention-read-only",
		{ source: RULED, tab: "settings", retention: { ok: RETENTION }, grants: SOURCE_MANAGER },
	],
	["settings-dirty", { source: RULED, tab: "settings", retention: { ok: RETENTION }, editedName: "Cart" }],
	["settings-empty-name", { source: RULED, tab: "settings", editedName: "" }],
	["settings-profiling", { source: KUBERNETES, tab: "settings", profiling: true }],
	["settings-member", { source: RULED, tab: "settings", grants: MEMBER, usage }],
	["settings-default", { source: DEFAULT_SOURCE, tab: "settings", retention: { ok: RETENTION } }],
	["settings-integration", { source: CLOUDFLARE, tab: "settings", retention: { ok: RETENTION } }],
	["settings-paused-integration", { source: GITHUB, tab: "settings" }],
	["delete-token-open", { source: RULED, tab: "settings", dialog: "delete" }],
	["delete-integration-open", { source: CLOUDFLARE, tab: "settings", dialog: "delete" }],
	["delete-github-open", { source: GITHUB, tab: "settings", dialog: "delete" }],
	["connection-loading", { source: CLOUDFLARE, tab: "connection" }],
	[
		"connection-cloudflare",
		{ source: CLOUDFLARE, tab: "connection", statuses: { cloudflare: { ok: CF_LIVE } } },
	],
	[
		"connection-prometheus",
		{ source: PROMETHEUS, tab: "connection", statuses: { scrapeTargets: { ok: TARGETS } } },
	],
	["connection-aws", { source: AWS, tab: "connection", statuses: { aws: { ok: awsStatus([RECEIVING]) } } }],
	["setup-on-integration", { source: CLOUDFLARE, tab: "setup", statuses: { cloudflare: { ok: CF_LIVE } } }],
]

/** The list the page reads: every fixture source unless the state says otherwise. */
export const listAnswerOf = (answers: DetailAnswers) => answers.list ?? { ok: DETAIL_SOURCES }
