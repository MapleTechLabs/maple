// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A provider's card drawing its connect flow part way through a step (`flow-states.ts`): the card
 * seeded into the case's state with `flow` props, its reads answered, and the spec it would report.
 */
import { ScrapeTargetId } from "@maple/domain/http"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Schema } from "effect"
import type { FlowSpec } from "./flow"
import { prometheusLayer, prometheusProps } from "../../integrations/providers/prometheus-fixtures"
import { PrometheusCardDef, prometheusCardImpl } from "../../integrations/providers/prometheus"
import { prometheusFlowSpec } from "../../integrations/providers/prometheus-flow"
import { initPrometheusCard, type PrometheusCardModel } from "../../integrations/providers/prometheus-model"
import { AwsMetricNamespace } from "@maple/primitives"
import { AwsCardDef, awsCardImpl } from "../../integrations/providers/aws"
import { awsLayer, awsProps } from "../../integrations/providers/aws-fixtures"
import { awsFlowSpec } from "../../integrations/providers/aws-flow"
import { type AwsCardModel, initAwsCard } from "../../integrations/providers/aws-model"
import { PENDING, SETUP } from "../../integrations/providers/aws-states"
import type { AwsSeed, FlowCase, GcpSeed, PlanetscaleSeed, ScrapeSeed } from "./flow-states"
import { resolveWindow } from "../../../../data/time-range"
import { gcpCardImpl } from "../../integrations/providers/gcp"
import { GcpCardDef } from "../../integrations/providers/gcp-def"
import { GCP_SCRIPTS } from "../../integrations/providers/gcp-data"
import { gcpLayer, gcpProps } from "../../integrations/providers/gcp-fixtures"
import { gcpFlowSpec } from "../../integrations/providers/gcp-flow"
import { setupOpened } from "../../integrations/providers/gcp-flow-update"
import { type GcpCardModel, initFlowConfigure, initGcpDraft } from "../../integrations/providers/gcp-model"
import { INTEGRATIONS_NOW } from "../../integrations/fixture-data"
import { planetscaleLayer, planetscaleProps } from "../../integrations/providers/planetscale-fixtures"
import { PlanetscaleCardDef, planetscaleCardImpl } from "../../integrations/providers/planetscale"
import { flowPickerOf, planetscaleFlowSpec } from "../../integrations/providers/planetscale-flow"
import {
	initPlanetscaleCard,
	type PlanetscaleCardModel,
} from "../../integrations/providers/planetscale-model"
import { PS_ORGANIZATIONS } from "../../integrations/providers/planetscale-states"

const idOf = Schema.decodeSync(ScrapeTargetId)

type ScrapeCase = FlowCase & Readonly<{ integration: "prometheus" | "warpstream"; scrape: ScrapeSeed }>

export const isScrapeCase = (c: FlowCase): c is ScrapeCase =>
	(c.integration === "prometheus" || c.integration === "warpstream") && c.scrape !== undefined

export const scrapeModelOf = (seed: ScrapeSeed): PrometheusCardModel => {
	const card = initPrometheusCard()
	const form = seed.form ?? {}
	const selected = seed.selected === undefined ? null : idOf(seed.selected)
	return {
		...card,
		form: {
			...card.form,
			...(form.url !== undefined && { url: Field.init(form.url) }),
			...(form.name !== undefined && { name: Field.init(form.name) }),
			...(form.serviceName !== undefined && { serviceName: Field.init(form.serviceName) }),
			...(form.interval !== undefined && { interval: Field.init(form.interval) }),
			authType: seed.authType ?? "none",
		},
		selectedId: selected,
		editingId: selected,
		isSaving: seed.isSaving === true,
		probing: seed.probing === true && selected !== null ? [selected] : [],
		probes: seed.probe === undefined || selected === null ? {} : { [selected]: seed.probe },
	}
}

const targetsOf = (c: FlowCase) => {
	const answer = c.statuses.scrapeTargets
	return answer !== undefined && "ok" in answer
		? Arr.filter(answer.ok, (target) => target.target_type === "prometheus")
		: []
}

const flowOf = (c: FlowCase) => ({ stage: c.stage, hasAddedTarget: c.hasAddedTarget === true })

export const scrapeFlowCard = (c: ScrapeCase) => ({
	component: PrometheusCardDef.make({ ...prometheusCardImpl, init: ($) => $.set(scrapeModelOf(c.scrape)) }),
	props: { ...prometheusProps({ integration: c.integration }), flow: flowOf(c) },
	layer: prometheusLayer({
		...(c.statuses.scrapeTargets !== undefined && { status: c.statuses.scrapeTargets }),
		...(c.scrape.checks !== undefined && { checks: { ok: c.scrape.checks } }),
	}),
})

type PlanetscaleCase = FlowCase & Readonly<{ integration: "planetscale"; planetscale: PlanetscaleSeed }>

export const isPlanetscaleCase = (c: FlowCase): c is PlanetscaleCase =>
	c.integration === "planetscale" && c.planetscale !== undefined

const psModelOf = (seed: PlanetscaleSeed): PlanetscaleCardModel => {
	const card = initPlanetscaleCard()
	return {
		...card,
		metricsMethod: seed.metricsMethod ?? null,
		tokenId: Field.init(seed.token?.id ?? ""),
		tokenSecret: Field.init(seed.token?.secret ?? ""),
		isSavingToken: seed.isSavingToken === true,
		tokenError: seed.tokenError ?? null,
		isReplacingToken: seed.isReplacingToken === true,
		isSelecting: seed.isSelecting === true,
	}
}

/** The seed's picks over the picker the status seeded, as a person's clicks would leave it. */
const psPickedOf = (c: PlanetscaleCase): PlanetscaleCardModel => {
	const status = okOf(c.statuses.planetscale)
	const seeded = flowPickerOf(psModelOf(c.planetscale), status)
	const picked = c.planetscale.selectedOrg !== undefined || c.planetscale.include !== undefined
	return picked
		? {
				...seeded,
				isPickerSeeded: true,
				selectedOrg: c.planetscale.selectedOrg ?? seeded.selectedOrg,
				...(c.planetscale.include !== undefined && {
					includeBranches: Field.init(c.planetscale.include),
				}),
			}
		: seeded
}

const okOf = <A>(answer: Readonly<{ ok: A }> | Readonly<{ failed: unknown }> | undefined): A | null =>
	answer !== undefined && "ok" in answer ? answer.ok : null

export const planetscaleFlowCard = (c: PlanetscaleCase) => {
	const status = c.statuses.planetscale
	const databases = c.statuses.planetscaleDatabases
	return {
		component: PlanetscaleCardDef.make({ ...planetscaleCardImpl, init: ($) => $.set(psPickedOf(c)) }),
		props: {
			...planetscaleProps({ isStarting: c.planetscale.isStarting === true }),
			flow: flowOf(c),
		},
		layer: planetscaleLayer({
			...(status !== undefined && { status }),
			...(databases !== undefined && { databases }),
			...(c.planetscale.organizations === true && {
				picker: { organizations: { ok: PS_ORGANIZATIONS } },
			}),
		}),
	}
}

type GcpCase = FlowCase & Readonly<{ integration: "gcp"; gcp: GcpSeed }>

export const isGcpCase = (c: FlowCase): c is GcpCase => c.integration === "gcp" && c.gcp !== undefined

const gcpConnectorsOf = (c: FlowCase) => okOf(c.statuses.gcp)?.connectors ?? []

/** The card's wizard as the seed left it: typed, picked, created, its setup opened. */
const gcpModelFor = (c: GcpCase): GcpCardModel => {
	const created = c.gcp.created === true ? (gcpConnectorsOf(c)[0] ?? null) : null
	const configure = { ...initFlowConfigure(), method: c.gcp.method ?? "script" }
	return {
		window: resolveWindow({ preset: "24h", snap: true, timeZone: "UTC" }, INTEGRATIONS_NOW),
		workloadFilter: "all",
		disconnect: null,
		removed: [],
		dismissingId: null,
		configure:
			created === null
				? configure
				: c.gcp.openedAgoMs === undefined
					? { ...configure, id: created.id }
					: setupOpened(configure, created, INTEGRATIONS_NOW - c.gcp.openedAgoMs),
		configureOpens: 0,
		isWriting: false,
		clockMs: null,
		draft: {
			...initGcpDraft(),
			scopeType: c.gcp.scopeType ?? "project",
			scopeId: Field.init(c.gcp.scopeId ?? ""),
			hostProjectId: Field.init(c.gcp.hostProjectId ?? ""),
			isCreating: c.gcp.isCreating === true,
			createError: c.gcp.createError ?? null,
			created,
		},
	}
}

export const gcpFlowCard = (c: GcpCase) => ({
	component: GcpCardDef.make({ ...gcpCardImpl, init: ($) => $.set(gcpModelFor(c)) }),
	props: { ...gcpProps(), flow: flowOf(c) },
	layer: gcpLayer({
		...(c.statuses.gcp !== undefined && { status: c.statuses.gcp }),
		disconnect: { scripts: { ok: GCP_SCRIPTS } },
	}),
})

type AwsCase = FlowCase & Readonly<{ integration: "aws"; aws: AwsSeed }>

export const isAwsCase = (c: FlowCase): c is AwsCase => c.integration === "aws" && c.aws !== undefined

const decodeNamespace = Schema.decodeUnknownSync(AwsMetricNamespace)

/** The card as the seed left it: the account form, the made connection, its setup, the stream picked. */
const awsModelFor = (c: AwsCase): AwsCardModel => {
	const seed = c.aws
	const flowId = okOf(c.statuses.aws)?.connections.at(-1)?.id ?? null
	const edited = seed.selection !== undefined || seed.metricsError !== undefined
	return {
		...initAwsCard(),
		isAdding: seed.isAdding === true,
		accountId: Field.init(seed.accountId ?? ""),
		isCreating: seed.isCreating === true,
		createError: seed.createError ?? null,
		newModules: seed.newModules ?? [],
		flowId: seed.isMadeLoading === true ? PENDING.id : null,
		setupId: seed.isSetupOpen === true ? flowId : null,
		...(edited &&
			flowId !== null && {
				metrics: {
					_tag: "Editing",
					id: flowId,
					selection:
						seed.selection === undefined
							? null
							: {
									id: flowId,
									regions: seed.selection.regions,
									namespaces: Arr.map(seed.selection.namespaces, (namespace) =>
										decodeNamespace(namespace),
									),
								},
					isPanelOpen: false,
					error: seed.metricsError ?? null,
				},
			}),
	}
}

export const awsFlowCard = (c: AwsCase) => ({
	component: AwsCardDef.make({ ...awsCardImpl, init: ($) => $.set(awsModelFor(c)) }),
	props: { ...awsProps({}), flow: flowOf(c) },
	layer: awsLayer({
		...(c.statuses.aws !== undefined && { status: c.statuses.aws }),
		...(c.aws.isSetupOpen === true && { setup: { id: PENDING.id, answer: { ok: SETUP } } }),
	}),
})

/** The spec the card reports in the case's state. */
export const flowSpecOf = (c: FlowCase): FlowSpec | null =>
	isAwsCase(c)
		? awsFlowSpec(awsModelFor(c), okOf(c.statuses.aws), INTEGRATIONS_NOW)
		: isGcpCase(c)
			? gcpFlowSpec({
					draft: gcpModelFor(c).draft,
					configure: gcpModelFor(c).configure,
					connectors: gcpConnectorsOf(c),
					nowMs: INTEGRATIONS_NOW,
				})
			: isPlanetscaleCase(c)
				? planetscaleFlowSpec({
						model: psPickedOf(c),
						status: okOf(c.statuses.planetscale),
						databases: okOf(c.statuses.planetscaleDatabases),
						isStarting: c.planetscale.isStarting === true,
						nowMs: INTEGRATIONS_NOW,
					})
				: isScrapeCase(c)
					? prometheusFlowSpec({
							integration: c.integration,
							model: scrapeModelOf(c.scrape),
							targets: targetsOf(c),
							latest: c.scrape.checks?.[0] ?? null,
							hasAddedTarget: c.hasAddedTarget === true,
						})
					: null
