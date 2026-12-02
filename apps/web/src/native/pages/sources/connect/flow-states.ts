/**
 * A provider's connect flow part way through a step (a form half filled, a probe out, a wizard on its
 * second page): states the page cannot be seeded into, because they live in the provider card's own
 * model. The Foldkit baselines draw `page/integrations`' flow view at each, the parity test the card.
 */
import type { V2GcpIntegration, V2PlanetScaleIntegration, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { INTEGRATIONS_NOW } from "../../integrations/fixture-data"
import { GCP_HEALTHY, GCP_WAITING, gcpConnector, gcpStatus } from "../../integrations/providers/gcp-data"
import { Array as Arr } from "effect"
import type { FlowStage } from "../../../../page/integrations/flow"
import type { DataIntegration } from "../../../../route/data-integrations"
import { ALL_ABSENT, type StatusAnswers } from "../../integrations/hub-states"
import {
	PS_DATABASES,
	PS_DEGRADED,
	PS_LIVE,
	PS_PENDING_ORG,
	PS_REVOKED,
	PS_SERVICE_TOKEN,
} from "../../integrations/providers/planetscale-states"
import { CHECKS, TARGET_DOWN, TARGET_UP, TARGETS } from "../../integrations/providers/prometheus-states"

/** Prometheus and WarpStream's card: the form typed, a target selected, a probe or a save out. */
export type ScrapeSeed = Readonly<{
	form?: Readonly<{ url?: string; name?: string; serviceName?: string; interval?: string }>
	authType?: "none" | "bearer" | "basic"
	/** The target this visit saved (selected), its probe out or answered, its checks read. */
	selected?: string
	isSaving?: boolean
	probing?: boolean
	probe?: Readonly<{ success: boolean; error: string | null }>
	checks?: ReadonlyArray<V2ScrapeTargetCheck>
}>

/** PlanetScale's card: the metrics token typed or out, the picker's organization and globs, a save out. */
export type PlanetscaleSeed = Readonly<{
	/** The page's connect start is out (the popup). */
	isStarting?: boolean
	metricsMethod?: "api" | "service_token"
	token?: Readonly<{ id: string; secret: string }>
	isSavingToken?: boolean
	tokenError?: string
	isReplacingToken?: boolean
	/** The organizations read answered (absent: still loading). */
	organizations?: boolean
	/** A pick that differs from what the status seeded. */
	selectedOrg?: string
	include?: string
	isSelecting?: boolean
}>

/** Google Cloud's new-connection wizard: the scope typed, the setup method, the create, its setup. */
export type GcpSeed = Readonly<{
	scopeType?: "project" | "folder" | "organization"
	scopeId?: string
	hostProjectId?: string
	method?: "script" | "manual" | "terraform" | "alchemy"
	isCreating?: boolean
	createError?: string
	/** The status's first connection is the one this visit created; its setup read answered. */
	created?: boolean
	/** When Go live's setup step opened (ms before the fixture clock). */
	openedAgoMs?: number
}>

export type FlowCase = Readonly<{
	integration: DataIntegration
	stage: FlowStage
	statuses: StatusAnswers
	hasAddedTarget?: boolean
	scrape?: ScrapeSeed
	planetscale?: PlanetscaleSeed
	gcp?: GcpSeed
}>

const scrapeTargets = { ...ALL_ABSENT, scrapeTargets: { ok: TARGETS } }

/** The saved target's own form, as a save leaves it. */
const savedForm = {
	url: TARGET_UP.url,
	name: TARGET_UP.name,
	serviceName: TARGET_UP.service_name ?? "",
	interval: String(TARGET_UP.scrape_interval_seconds),
}

/** The newest scheduled check failed (the history otherwise as `CHECKS`). */
const FAILED_CHECK: ReadonlyArray<V2ScrapeTargetCheck> = [
	...Arr.map(Arr.take(CHECKS, 1), (check) => ({
		...check,
		success: false,
		duration_seconds: 10,
		samples_scraped: null,
		samples_post_metric_relabeling: null,
		message: "context deadline exceeded",
	})),
	...CHECKS.slice(1),
]

const scrapeStates = (
	integration: "prometheus" | "warpstream",
): ReadonlyArray<readonly [string, FlowCase]> => {
	const base = { integration, statuses: scrapeTargets, hasAddedTarget: integration === "warpstream" }
	return [
		[
			`${integration}-form-half`,
			{ ...base, stage: "connect", scrape: { form: { url: "https://metrics.exa" } } },
		],
		[
			`${integration}-form-basic`,
			{
				...base,
				stage: "connect",
				scrape: { form: { url: "https://metrics.example.com/metrics" }, authType: "basic" },
			},
		],
		[
			`${integration}-saving`,
			{ ...base, stage: "connect", scrape: { form: { url: TARGET_UP.url }, isSaving: true } },
		],
		[
			`${integration}-probing`,
			{ ...base, stage: "connect", scrape: { form: savedForm, selected: TARGET_UP.id, probing: true } },
		],
		[
			`${integration}-probe-ok`,
			{
				...base,
				stage: "connect",
				scrape: { form: savedForm, selected: TARGET_UP.id, probe: { success: true, error: null } },
			},
		],
		[
			`${integration}-probe-failed`,
			{
				...base,
				stage: "connect",
				scrape: {
					form: { url: TARGET_DOWN.url },
					selected: TARGET_DOWN.id,
					probe: { success: false, error: TARGET_DOWN.last_scrape_error },
				},
			},
		],
		[
			`${integration}-choose-saved`,
			{ ...base, stage: "choose", scrape: { form: savedForm, selected: TARGET_UP.id } },
		],
		[
			`${integration}-choose-edited`,
			{
				...base,
				stage: "choose",
				scrape: {
					form: { ...savedForm, name: "node-prod", serviceName: "" },
					selected: TARGET_UP.id,
				},
			},
		],
		[
			`${integration}-choose-invalid`,
			{
				...base,
				stage: "choose",
				scrape: { form: { ...savedForm, interval: "2" }, selected: TARGET_UP.id },
			},
		],
		[
			`${integration}-live-checks`,
			{ ...base, stage: "live", scrape: { form: savedForm, selected: TARGET_UP.id, checks: CHECKS } },
		],
		[
			`${integration}-live-failing`,
			{
				...base,
				stage: "live",
				scrape: { form: savedForm, selected: TARGET_UP.id, checks: FAILED_CHECK },
			},
		],
		[
			`${integration}-live-first`,
			{ ...base, stage: "live", scrape: { form: savedForm, selected: TARGET_UP.id, checks: [] } },
		],
	]
}

const ps = (status: V2PlanetScaleIntegration) => ({
	...ALL_ABSENT,
	planetscale: { ok: status },
	planetscaleDatabases: { ok: PS_DATABASES },
})

const psCase = (
	stage: FlowStage,
	status: V2PlanetScaleIntegration | null,
	planetscale: PlanetscaleSeed,
): FlowCase => ({
	integration: "planetscale",
	stage,
	statuses: status === null ? ALL_ABSENT : ps(status),
	planetscale,
})

const PLANETSCALE_STATES: ReadonlyArray<readonly [string, FlowCase]> = [
	["planetscale-starting", psCase("connect", null, { isStarting: true })],
	["planetscale-pending-org", psCase("connect", PS_PENDING_ORG, {})],
	["planetscale-revoked", psCase("connect", PS_REVOKED, {})],
	["planetscale-token-form", psCase("connect", PS_LIVE, { metricsMethod: "service_token" })],
	[
		"planetscale-token-typed",
		psCase("connect", PS_LIVE, {
			metricsMethod: "service_token",
			token: { id: "tok_7kq2", secret: "pscale_tkn_abc" },
		}),
	],
	[
		"planetscale-token-saving",
		psCase("connect", PS_LIVE, {
			metricsMethod: "service_token",
			token: { id: "tok_7kq2", secret: "pscale_tkn_abc" },
			isSavingToken: true,
		}),
	],
	[
		"planetscale-token-error",
		psCase("connect", PS_LIVE, {
			metricsMethod: "service_token",
			token: { id: "tok_7kq2", secret: "pscale_tkn_abc" },
			tokenError: "The token is missing read_metrics_endpoints.",
		}),
	],
	["planetscale-token-attached", psCase("connect", PS_SERVICE_TOKEN, {})],
	["planetscale-token-replacing", psCase("connect", PS_SERVICE_TOKEN, { isReplacingToken: true })],
	["planetscale-choose-orgs", psCase("choose", PS_LIVE, { organizations: true })],
	[
		"planetscale-choose-unsaved",
		psCase("choose", PS_LIVE, { organizations: true, selectedOrg: "acme-labs", include: "main" }),
	],
	[
		"planetscale-choose-selecting",
		psCase("choose", PS_LIVE, { organizations: true, selectedOrg: "acme-labs", isSelecting: true }),
	],
	["planetscale-choose-pending", psCase("choose", PS_PENDING_ORG, { organizations: true })],
	[
		"planetscale-choose-pending-picked",
		psCase("choose", PS_PENDING_ORG, { organizations: true, selectedOrg: "acme" }),
	],
	["planetscale-live-revoked", psCase("live", PS_REVOKED, {})],
	["planetscale-live-degraded", psCase("live", PS_DEGRADED, {})],
]

const MIN = 60_000
const minutesAgo = (minutes: number) => new Date(INTEGRATIONS_NOW - minutes * MIN).toISOString()

/** Created a minute ago; the script has not reported. */
const GCP_FRESH = gcpStatus([
	gcpConnector(1, {
		created_at: minutesAgo(1),
		setup_reported_at: null,
		applied_logs_enabled: null,
		applied_metrics_enabled: null,
		last_log_received_at: null,
		last_metrics_received_at: null,
	}),
])

/** Created 40 minutes ago and the script never reported. */
const GCP_SILENT = gcpStatus([
	gcpConnector(1, {
		created_at: minutesAgo(40),
		setup_reported_at: null,
		applied_logs_enabled: null,
		applied_metrics_enabled: null,
		last_log_received_at: null,
		last_metrics_received_at: null,
	}),
])

const gcpCase = (stage: FlowStage, status: V2GcpIntegration, gcp: GcpSeed): FlowCase => ({
	integration: "gcp",
	stage,
	statuses: { ...ALL_ABSENT, gcp: { ok: status } },
	gcp,
})

const PROJECT = { scopeId: "acme-prod" } as const
const EMPTY = gcpStatus([])

const GCP_STATES: ReadonlyArray<readonly [string, FlowCase]> = [
	["gcp-project-typed", gcpCase("connect", EMPTY, PROJECT)],
	["gcp-project-bad", gcpCase("connect", EMPTY, { scopeId: "Acme Prod!" })],
	["gcp-folder-no-host", gcpCase("connect", EMPTY, { scopeType: "folder", scopeId: "123456789012" })],
	[
		"gcp-folder-bad-host",
		gcpCase("connect", EMPTY, { scopeType: "folder", scopeId: "123456789012", hostProjectId: "X" }),
	],
	[
		"gcp-organization-ready",
		gcpCase("connect", EMPTY, {
			scopeType: "organization",
			scopeId: "998877665544",
			hostProjectId: "acme-host",
		}),
	],
	["gcp-method-terraform", gcpCase("connect", EMPTY, { ...PROJECT, method: "terraform" })],
	["gcp-choose-new", gcpCase("choose", EMPTY, PROJECT)],
	["gcp-choose-creating", gcpCase("choose", EMPTY, { ...PROJECT, isCreating: true })],
	[
		"gcp-choose-error",
		gcpCase("choose", EMPTY, { ...PROJECT, createError: "Maple can't reach project acme-prod." }),
	],
	["gcp-connect-created", gcpCase("connect", GCP_FRESH, { ...PROJECT, created: true })],
	["gcp-choose-created", gcpCase("choose", GCP_FRESH, { ...PROJECT, created: true })],
	["gcp-live-script", gcpCase("live", GCP_FRESH, { ...PROJECT, created: true, openedAgoMs: MIN })],
	[
		"gcp-live-manual",
		gcpCase("live", GCP_FRESH, { ...PROJECT, method: "manual", created: true, openedAgoMs: MIN }),
	],
	[
		"gcp-live-terraform",
		gcpCase("live", GCP_FRESH, { ...PROJECT, method: "terraform", created: true, openedAgoMs: MIN }),
	],
	["gcp-live-silent", gcpCase("live", GCP_SILENT, { ...PROJECT, created: true, openedAgoMs: 40 * MIN })],
	["gcp-live-waiting", gcpCase("live", GCP_WAITING, { ...PROJECT, created: true, openedAgoMs: 10 * MIN })],
	["gcp-live-healthy", gcpCase("live", GCP_HEALTHY, { ...PROJECT, created: true, openedAgoMs: 10 * MIN })],
]

export const FLOW_STATES: ReadonlyArray<readonly [string, FlowCase]> = [
	...scrapeStates("prometheus"),
	...scrapeStates("warpstream"),
	...PLANETSCALE_STATES,
	...GCP_STATES,
]
