/** The status pages list's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import * as Policy from "@maple/domain/policy"
import type { V2StatusPage, V2StatusPageIncident } from "@maple/domain/http/v2"
import { makeComponent, makeSnapshot } from "@maple/status-page/fixtures"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { NOW } from "../../../page/kit/alert-test-rows"
import { monitorId } from "../../../page/kit/uptime/test-monitors"
import { type StatusPageSummary, summarizePage } from "../../../page/status-pages/shared/derive"
import { incident, pageId, statusPage } from "../../../page/status-pages/shared/test-pages"

export const LIST_NOW = NOW
/** A stand-in org key (`statusPageOrgKey` is a digest; any 12 hex digits draw the same). */
export const LIST_ORG_KEY = "b00995ea1f46"

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])

const summaryOf = (
	page: V2StatusPage,
	snapshot: Parameters<typeof makeSnapshot>[0] = {},
	incidents: ReadonlyArray<V2StatusPageIncident> = [],
): StatusPageSummary => summarizePage({ page, snapshot: makeSnapshot(snapshot), incidents })

const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString()

/** A live page: grouped components, one monitored and one set by hand, two open incidents and a maintenance. */
const LIVE: StatusPageSummary = (() => {
	const snapshot = makeSnapshot({
		components: [
			makeComponent(0, { name: "API", group: "Platform", status: "partial_outage" }),
			makeComponent(1, { name: "Dashboard", group: "Platform" }),
			makeComponent(2, { name: "Docs", monitored: false, days: [] }),
		],
	})
	return summarizePage({
		page: statusPage({ favicon_url: null }),
		snapshot,
		incidents: [
			incident(1, { title: "Elevated API errors" }),
			incident(2, { title: "Slow search", published: false }),
			incident(3, {
				kind: "maintenance",
				status: "scheduled",
				title: "Database upgrade",
				scheduled_start: at(24),
				scheduled_end: at(26),
				published: false,
			}),
		],
		components: [
			{ id: snapshot.components[0]?.id ?? "", monitor_id: monitorId(1) },
			{ id: snapshot.components[1]?.id ?? "", monitor_id: monitorId(2) },
			{ id: snapshot.components[2]?.id ?? "", monitor_id: null },
		],
	})
})()

const PASSWORD = summaryOf(
	statusPage({
		id: pageId(2),
		slug: "acme-partners",
		name: "Partners",
		visibility: "password",
		has_password: true,
	}),
)
const INTERNAL = summaryOf(
	statusPage({ id: pageId(3), slug: "acme-internal", name: "Internal", visibility: "internal" }),
)
const DRAFT = summaryOf(
	statusPage({ id: pageId(4), slug: "acme-draft", name: "Draft page", draft: true, published_at: null }),
)
const EMPTY = summaryOf(statusPage({ id: pageId(5), slug: "acme-empty", name: "Empty page" }), {
	components: [],
})
const FAILED_PUBLISH = summaryOf(
	statusPage({
		id: pageId(6),
		slug: "acme-failed",
		name: "Failed publish",
		last_publish_error: "The status Worker refused the snapshot",
	}),
)

export const LIST_PAGES: ReadonlyArray<StatusPageSummary> = [
	LIVE,
	PASSWORD,
	INTERNAL,
	DRAFT,
	EMPTY,
	FAILED_PUBLISH,
]

export type ListCase = Readonly<{
	/** The read's answer; absent while it loads. */
	answer?: { readonly ok: ReadonlyArray<StatusPageSummary> } | { readonly failed: LoadFailure }
	grants?: ReadonlyArray<Policy.Permission>
	/** The org key has not been derived yet. */
	noOrgKey?: boolean
	/** The delete dialog open on the first page, and whether its delete runs. */
	deleting?: { readonly pending: boolean }
}>

const FAILURE = toLoadFailure(new Error("down"))

export const LIST_STATES: ReadonlyArray<readonly [string, ListCase]> = [
	["loading", {}],
	["failed", { answer: { failed: FAILURE } }],
	["empty", { answer: { ok: [] } }],
	["empty-member", { answer: { ok: [] }, grants: MEMBER }],
	["pages", { answer: { ok: LIST_PAGES } }],
	["pages-member", { answer: { ok: LIST_PAGES }, grants: MEMBER }],
	["no-org-key", { answer: { ok: LIST_PAGES }, noOrgKey: true }],
	["delete-open", { answer: { ok: LIST_PAGES }, deleting: { pending: false } }],
	["delete-pending", { answer: { ok: LIST_PAGES }, deleting: { pending: true } }],
]
