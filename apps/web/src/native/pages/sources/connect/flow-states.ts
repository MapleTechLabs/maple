/**
 * A provider's connect flow part way through a step (a form half filled, a probe out, a wizard on its
 * second page): states the page cannot be seeded into, because they live in the provider card's own
 * model. The Foldkit baselines draw `page/integrations`' flow view at each, the parity test the card.
 */
import type { V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { Array as Arr } from "effect"
import type { FlowStage } from "../../../../page/integrations/flow"
import type { DataIntegration } from "../../../../route/data-integrations"
import { ALL_ABSENT, type StatusAnswers } from "../../integrations/hub-states"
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

export type FlowCase = Readonly<{
	integration: DataIntegration
	stage: FlowStage
	statuses: StatusAnswers
	hasAddedTarget?: boolean
	scrape?: ScrapeSeed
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

export const FLOW_STATES: ReadonlyArray<readonly [string, FlowCase]> = [
	...scrapeStates("prometheus"),
	...scrapeStates("warpstream"),
]
