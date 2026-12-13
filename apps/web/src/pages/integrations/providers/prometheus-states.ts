/** Prometheus and WarpStream's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import type * as Policy from "@maple/domain/policy"
import { ScrapeTargetPublicId, V2ScrapeTarget, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { ScrapeTargetId } from "@maple/domain/http"
import { DateTime, Number as Num, Schema } from "effect"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { INTEGRATIONS_NOW, PROMETHEUS_TARGET } from "../fixture-data"

/** A target id on the wire (`scrp_…`), from the UUID it encodes. */
const publicId = (uuid: string) =>
	Schema.encodeSync(ScrapeTargetPublicId)(Schema.decodeSync(ScrapeTargetId)(uuid))

const at = (msAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(INTEGRATIONS_NOW, msAgo)))

const target = (fields: Partial<typeof V2ScrapeTarget.Encoded>): V2ScrapeTarget =>
	Schema.decodeSync(V2ScrapeTarget)({ ...Schema.encodeSync(V2ScrapeTarget)(PROMETHEUS_TARGET), ...fields })

/** Up: scraped a minute ago. */
export const TARGET_UP = target({ last_scrape_at: at(60_000) })

/** Down: a bearer target with a service, failing since its last success ten minutes ago. */
export const TARGET_DOWN = target({
	id: publicId("7b1e4c2a-9d3f-4a6b-8c5e-1f2a3b4c5d6e"),
	name: "api-gateway",
	service_name: "checkout-api",
	url: "https://gateway.example.com:9100/metrics",
	auth_type: "bearer",
	has_credentials: true,
	last_scrape_at: at(600_000),
	last_scrape_error: 'Get "https://gateway.example.com:9100/metrics": context deadline exceeded',
})

/** Disabled, and managed by an integration: its menu items lock. */
export const TARGET_MANAGED = target({
	id: publicId("2c4e6a8b-1d3f-4b5c-9e7a-6f8d0b2c4e6a"),
	name: "warpstream-agent",
	url: "https://agent.warpstream.example:8080/metrics",
	auth_type: "basic",
	has_credentials: true,
	managed_by: "warpstream",
	enabled: false,
	scrape_interval_seconds: 60,
})

export const TARGETS: ReadonlyArray<V2ScrapeTarget> = [TARGET_UP, TARGET_DOWN, TARGET_MANAGED]

const check = (msAgo: number, fields: Partial<typeof V2ScrapeTargetCheck.Encoded>): V2ScrapeTargetCheck =>
	Schema.decodeSync(V2ScrapeTargetCheck)({
		object: "scrape_target.check",
		timestamp: at(msAgo),
		success: true,
		sub_target_key: null,
		duration_seconds: 0.42,
		samples_scraped: 1250,
		samples_post_metric_relabeling: 1250,
		message: null,
		...fields,
	})

export const CHECKS: ReadonlyArray<V2ScrapeTargetCheck> = [
	check(30_000, {}),
	check(45_000, {
		success: false,
		duration_seconds: 10,
		samples_scraped: null,
		samples_post_metric_relabeling: null,
		message: "context deadline exceeded",
	}),
	check(60_000, { duration_seconds: 0.38, samples_scraped: 1180, samples_post_metric_relabeling: 1100 }),
]

export type PrometheusCase = Readonly<{
	/** The page: Prometheus (default) or WarpStream. */
	integration?: "prometheus" | "warpstream"
	/** The target list's answer; absent: still loading. */
	status?: Readonly<{ ok: ReadonlyArray<V2ScrapeTarget> }> | Readonly<{ failed: typeof FAILURE }>
	/** A source's own target, shown alone (`/sources/$id`). */
	focusId?: string
	grants?: ReadonlyArray<Policy.Permission>
	/** The target clicked; its checks answer as `checks` says (absent: still loading). */
	selected?: string
	checks?: Readonly<{ ok: ReadonlyArray<V2ScrapeTargetCheck> }> | Readonly<{ failed: typeof FAILURE }>
	toggling?: string
	probing?: string
	/** The edit dialog open on a target; `saving` submits it. */
	edit?: string
	saving?: boolean
	/** The delete confirmation open on a target; `pending` confirms it. */
	deleting?: Readonly<{ id: string; pending: boolean }>
}>

const LIST = { status: { ok: TARGETS } } as const

export const PROMETHEUS_STATES: ReadonlyArray<readonly [string, PrometheusCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["empty", { status: { ok: [] } }],
	["empty-warpstream", { integration: "warpstream", status: { ok: [] } }],
	["list", LIST],
	["list-warpstream", { ...LIST, integration: "warpstream" }],
	["member", { ...LIST, grants: MEMBER }],
	["selected-loading", { ...LIST, selected: TARGET_UP.id }],
	["selected", { ...LIST, selected: TARGET_UP.id, checks: { ok: CHECKS } }],
	["selected-down", { ...LIST, selected: TARGET_DOWN.id, checks: { ok: CHECKS } }],
	["selected-no-checks", { ...LIST, selected: TARGET_MANAGED.id, checks: { ok: [] } }],
	["checks-failed", { ...LIST, selected: TARGET_UP.id, checks: { failed: FAILURE } }],
	["toggling", { ...LIST, toggling: TARGET_UP.id }],
	["probing", { ...LIST, probing: TARGET_DOWN.id }],
	["edit", { ...LIST, edit: TARGET_UP.id }],
	["edit-bearer", { ...LIST, edit: TARGET_DOWN.id }],
	["edit-basic", { ...LIST, edit: TARGET_MANAGED.id }],
	["edit-saving", { ...LIST, edit: TARGET_UP.id, saving: true }],
	["delete-open", { ...LIST, deleting: { id: TARGET_DOWN.id, pending: false } }],
	["delete-pending", { ...LIST, deleting: { id: TARGET_DOWN.id, pending: true } }],
	["focus", { ...LIST, focusId: TARGET_DOWN.id }],
	["focus-missing", { ...LIST, focusId: "0e9d8c7b-6a5f-4e3d-8c1b-0a9f8e7d6c5b" }],
]
