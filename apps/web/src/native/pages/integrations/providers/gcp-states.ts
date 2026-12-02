/** Google Cloud's card, dialog and wizard states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import type { V2GcpIntegration, V2GcpSetupScripts } from "@maple/domain/http/v2"
import type { GcpResourcesResponse } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { FleetRead } from "../../../../page/infra-integrations/gcp/data"
import type {
	GcpFlags,
	LogFilterDraft,
	SetupMethod,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import type {
	LogVolume,
	RemovedConnector,
} from "../../../../page/infra-integrations/gcp/integration/gcp-schema"
import { FAILURE } from "../detail/piece-states"
import {
	GCP_CHANGES_PENDING,
	GCP_CLEANED,
	GCP_FAILING,
	GCP_FLEET,
	GCP_HEALTHY,
	GCP_INVENTORY,
	GCP_LOG_VOLUME,
	GCP_LOGS_ONLY,
	GCP_NO_METRICS,
	GCP_NOTHING_SEEN,
	GCP_OVERDUE,
	GCP_REMOVED,
	GCP_SCRIPTS,
	GCP_SEVERAL,
	GCP_STUCK,
	GCP_WAITING,
	gcpStatus,
} from "./gcp-data"

/** A read's answer; absent, it is still out. */
export type GcpAnswer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type GcpConfigureCase = Readonly<{
	/** The connection, by its place in the status (1 unless said). */
	connector?: number
	stage: "choose" | "method" | "apply"
	flags?: Partial<GcpFlags>
	filter?: LogFilterDraft
	isFilterOpen?: boolean
	isConfirmOpen?: boolean
	isSaving?: boolean
	method?: SetupMethod
	/** The run step: how long ago it opened, and whether it was a rerun. */
	opened?: Readonly<{ msAgo: number; rerun: boolean }>
	scripts?: GcpAnswer<V2GcpSetupScripts>
	isScriptExpanded?: boolean
	/** The coding-agent prompt in the file's place, and whether its copy worked. */
	prompt?: boolean | null
	isConfirmingRemoval?: boolean
}>

export type GcpCase = Readonly<{
	status?: GcpAnswer<V2GcpIntegration>
	band?: Readonly<{
		logVolume?: GcpAnswer<LogVolume>
		fleet?: GcpAnswer<ReadonlyArray<FleetRead>>
		inventory?: GcpAnswer<GcpResourcesResponse>
	}>
	/** The workloads filter's chip clicked, and its place among the chips. */
	workloadFilter?: Readonly<{ value: string; index: number }>
	removed?: ReadonlyArray<RemovedConnector>
	disconnect?: Readonly<{
		connector?: number
		scripts?: GcpAnswer<V2GcpSetupScripts>
		isScriptShown?: boolean
		isPending?: boolean
	}>
	/** The dismiss confirmation, for the first removed entry. */
	isDismissOpen?: boolean
	configure?: GcpConfigureCase
}>

const ok = <A>(value: A) => ({ ok: value })

const BAND = {
	logVolume: ok(GCP_LOG_VOLUME),
	fleet: ok(GCP_FLEET),
	inventory: ok(GCP_INVENTORY),
}

const healthy: GcpCase = { status: ok(GCP_HEALTHY), band: BAND }
const fresh: GcpCase = { status: ok(GCP_NOTHING_SEEN) }
const opened = { msAgo: 0, rerun: false }
const scripts = ok(GCP_SCRIPTS)

const apply = (base: GcpCase, configure: Omit<GcpConfigureCase, "stage">): GcpCase => ({
	...base,
	configure: { stage: "apply", opened, scripts, ...configure },
})

export const GCP_STATES: ReadonlyArray<readonly [string, GcpCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-connected", { status: ok(gcpStatus([])) }],
	["not-connected-cleanup", { status: ok(gcpStatus([])), removed: GCP_REMOVED }],
	["healthy", healthy],
	["band-loading", { status: ok(GCP_HEALTHY) }],
	[
		"band-failed",
		{
			status: ok(GCP_HEALTHY),
			band: {
				logVolume: { failed: FAILURE },
				fleet: { failed: FAILURE },
				inventory: { failed: FAILURE },
			},
		},
	],
	["band-filtered", { ...healthy, workloadFilter: { value: "cloudRun", index: 1 } }],
	["logs-only", { status: ok(GCP_LOGS_ONLY), band: { logVolume: ok(GCP_LOG_VOLUME) } }],
	["nothing-seen", fresh],
	["failing", { status: ok(GCP_FAILING), band: BAND }],
	["changes-pending", { status: ok(GCP_CHANGES_PENDING), band: BAND }],
	["waiting", { status: ok(GCP_WAITING) }],
	["overdue", { status: ok(GCP_OVERDUE) }],
	["several", { status: ok(GCP_SEVERAL), band: BAND, removed: GCP_REMOVED.slice(0, 1) }],
	["no-metrics", { status: ok(GCP_NO_METRICS), band: { logVolume: ok(GCP_LOG_VOLUME) } }],
	["dismiss-open", { status: ok(gcpStatus([])), removed: GCP_REMOVED, isDismissOpen: true }],
	["disconnect-quiet", { ...fresh, disconnect: {} }],
	["disconnect-quiet-pending", { ...fresh, disconnect: { isPending: true } }],
	["disconnect-cleanup-loading", { ...healthy, disconnect: {} }],
	["disconnect-cleanup", { ...healthy, disconnect: { scripts } }],
	["disconnect-cleanup-shown", { ...healthy, disconnect: { scripts, isScriptShown: true } }],
	["disconnect-cleanup-failed", { ...healthy, disconnect: { scripts: { failed: FAILURE } } }],
	["disconnect-cleaned", { status: ok(GCP_CLEANED), disconnect: { scripts } }],
	["configure-choose", { ...healthy, configure: { stage: "choose" } }],
	[
		"configure-choose-security",
		{ ...healthy, configure: { stage: "choose", flags: { security_enabled: true } } },
	],
	["configure-choose-filter", { ...healthy, configure: { stage: "choose", isFilterOpen: true } }],
	[
		"configure-choose-filter-set",
		{
			...healthy,
			configure: {
				stage: "choose",
				isFilterOpen: true,
				filter: { keep: false, runtimes: ["cloud_run"] },
			},
		},
	],
	[
		"configure-choose-last-on",
		{ ...healthy, configure: { stage: "choose", flags: { metrics_enabled: false } } },
	],
	["configure-choose-no-metrics", { status: ok(GCP_NO_METRICS), configure: { stage: "choose" } }],
	[
		"configure-confirm",
		{ ...healthy, configure: { stage: "choose", flags: { logs_enabled: false }, isConfirmOpen: true } },
	],
	[
		"configure-confirm-saving",
		{
			...healthy,
			configure: {
				stage: "choose",
				flags: { logs_enabled: false },
				isConfirmOpen: true,
				isSaving: true,
			},
		},
	],
	["configure-method", { ...healthy, configure: { stage: "method" } }],
	["configure-method-new", { ...fresh, configure: { stage: "method" } }],
	["configure-method-alchemy", { ...healthy, configure: { stage: "method", method: "alchemy" } }],
	["configure-apply-loading", { ...fresh, configure: { stage: "apply", opened } }],
	["configure-apply-script", apply(fresh, {})],
	["configure-apply-expanded", apply(fresh, { isScriptExpanded: true })],
	["configure-apply-failed", apply(fresh, { scripts: { failed: FAILURE } })],
	["configure-apply-overdue", apply({ status: ok(GCP_STUCK) }, {})],
	["stuck", { status: ok(GCP_STUCK) }],
	["configure-apply-done", apply({ status: ok(GCP_WAITING) }, {})],
	["configure-apply-removing", apply({ status: ok(GCP_CHANGES_PENDING) }, {})],
	["configure-apply-manual", apply(fresh, { method: "manual" })],
	[
		"configure-apply-manual-removal",
		apply({ status: ok(GCP_CHANGES_PENDING) }, { method: "manual", isConfirmingRemoval: true }),
	],
	["configure-apply-terraform", apply(fresh, { method: "terraform" })],
	["configure-apply-alchemy-prompt", apply(fresh, { method: "alchemy", prompt: true })],
	["configure-apply-prompt-failed", apply(fresh, { method: "terraform", prompt: false })],
	["configure-several-folder", { status: ok(GCP_SEVERAL), configure: { stage: "choose", connector: 2 } }],
]

/** The header's status line per connection mix: one healthy, failing, waiting, nothing seen, three mixed. */
export const GCP_HEADER_STATES: ReadonlyArray<readonly [string, V2GcpIntegration]> = [
	["healthy", GCP_HEALTHY],
	["failing", GCP_FAILING],
	["waiting", GCP_WAITING],
	["nothing-seen", GCP_NOTHING_SEEN],
	["several", GCP_SEVERAL],
]
