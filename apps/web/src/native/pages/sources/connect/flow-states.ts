/**
 * A provider's connect flow part way through a step (a form half filled, a probe out, a wizard on its
 * second page): states the page cannot be seeded into, because they live in the provider card's own
 * model. The Foldkit baselines draw `page/integrations`' flow view at each, the parity test the card.
 */
import type { V2PlanetScaleIntegration, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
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

export type FlowCase = Readonly<{
	integration: DataIntegration
	stage: FlowStage
	statuses: StatusAnswers
	hasAddedTarget?: boolean
	scrape?: ScrapeSeed
	planetscale?: PlanetscaleSeed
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

export const FLOW_STATES: ReadonlyArray<readonly [string, FlowCase]> = [
	...scrapeStates("prometheus"),
	...scrapeStates("warpstream"),
	...PLANETSCALE_STATES,
]
