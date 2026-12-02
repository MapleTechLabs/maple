// Baselines: the Foldkit connect flow part way through a step (`flow-states.ts`), its HTML and the spec it
// answers, written while `page/integrations`' flow views still render.
import { foldkitHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import * as Field from "@maple/views/ui/field"
import * as Select from "@maple/views/ui/select"
import { ScrapeTargetId } from "@maple/domain/http"
import { Array as Arr, Effect, Schema } from "effect"
import { AsyncData } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import { beforeAll, describe, expect, it } from "vitest"
import { flowOf } from "../../../../page/integrations/flow"
import type { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { flowView } from "../../../../page/integrations/view-flow"
import { foldkitModelOf } from "../../integrations/detail/foldkit-model"
import { PS_ORGANIZATIONS } from "../../integrations/providers/planetscale-states"
import * as ToggleGroup from "@maple/views/ui/toggle-group"
import { initConfigure } from "../../../../page/infra-integrations/gcp/integration/gcp-configure"
import { SCOPE_TYPES } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import { gcpConnectors } from "../../../../page/infra-integrations/gcp/integration/update-gcp"
import { INTEGRATIONS_NOW } from "../../integrations/fixture-data"
import { GCP_SCRIPTS } from "../../integrations/providers/gcp-data"
import type { V2AwsIntegration } from "@maple/domain/http/v2"
import { AwsMetricNamespace } from "@maple/primitives"
import { fold } from "../../../../page/integrations/derive"
import { PENDING, SETUP } from "../../integrations/providers/aws-states"
import {
	type AwsSeed,
	FLOW_STATES,
	type FlowCase,
	type GcpSeed,
	type PlanetscaleSeed,
	type ScrapeSeed,
} from "./flow-states"

const idOf = Schema.decodeSync(ScrapeTargetId)

const AUTH_INDEX = { none: 0, bearer: 1, basic: 2 } as const

const seededScrape = (model: Model, seed: ScrapeSeed): Model => {
	const card = model.prometheusCard
	const form = seed.form ?? {}
	const authType = seed.authType ?? "none"
	const selected = seed.selected === undefined ? null : idOf(seed.selected)
	return {
		...model,
		prometheusCard: {
			...card,
			form: {
				...card.form,
				...(form.url !== undefined && { url: Field.init(form.url) }),
				...(form.name !== undefined && { name: Field.init(form.name) }),
				...(form.serviceName !== undefined && { serviceName: Field.init(form.serviceName) }),
				...(form.interval !== undefined && { interval: Field.init(form.interval) }),
				authType,
			},
			authSelect: Select.init("scrape-auth-type", {
				value: authType,
				selectedIndex: AUTH_INDEX[authType],
			}),
			selectedId: selected,
			editingId: selected,
			isSaving: seed.isSaving === true,
			probing: seed.probing === true && selected !== null ? [selected] : [],
			probes: seed.probe === undefined || selected === null ? {} : { [selected]: seed.probe },
			checks:
				seed.checks === undefined || selected === null
					? { key: null, data: AsyncData.Idle() }
					: { key: selected, data: AsyncData.Success({ data: seed.checks }) },
		},
	}
}

const seededPlanetscale = (model: Model, seed: PlanetscaleSeed): Model => {
	const card = model.planetscaleCard
	return {
		...model,
		connect: { ...model.connect, isStarting: seed.isStarting === true },
		planetscaleCard: {
			...card,
			metricsMethod: seed.metricsMethod ?? null,
			tokenId: Field.init(seed.token?.id ?? ""),
			tokenSecret: Field.init(seed.token?.secret ?? ""),
			isSavingToken: seed.isSavingToken === true,
			tokenError: seed.tokenError ?? null,
			isReplacingToken: seed.isReplacingToken === true,
			organizations:
				seed.organizations === true
					? { key: "organizations", data: AsyncData.Success({ data: PS_ORGANIZATIONS }) }
					: card.organizations,
			selectedOrg: seed.selectedOrg ?? card.selectedOrg,
			includeBranches: seed.include === undefined ? card.includeBranches : Field.init(seed.include),
			isSelecting: seed.isSelecting === true,
		},
	}
}

const seededGcp = (model: Model, seed: GcpSeed): Model => {
	const connectors = gcpConnectors(model)
	const base = model.gcpCard.configure ?? initConfigure({ _tag: "New" }, connectors, true)
	const scopeType = seed.scopeType ?? "project"
	const created = seed.created === true ? (connectors[0] ?? null) : null
	return {
		...model,
		gcpCard: {
			...model.gcpCard,
			configure: {
				...base,
				scopeType,
				// Highlighted where the click that picked it left the focus.
				scopeGroup: {
					...ToggleGroup.init({ label: "What should Maple watch?", values: [scopeType] }),
					highlightedIndex: Math.max(0, SCOPE_TYPES.indexOf(scopeType)),
				},
				scopeId: Field.init(seed.scopeId ?? ""),
				hostProjectId: Field.init(seed.hostProjectId ?? ""),
				method: seed.method ?? "script",
				isCreating: seed.isCreating === true,
				createError: seed.createError ?? null,
				...(created !== null && {
					target: { _tag: "Connection", id: created.id, stage: "apply" },
					created,
					scripts: { key: "scripts", data: AsyncData.Success({ data: GCP_SCRIPTS }) },
					sinkExisted: created.applied_logs_enabled === true,
				}),
				...(created !== null &&
					seed.openedAgoMs !== undefined && {
						opened: {
							at: INTEGRATIONS_NOW - seed.openedAgoMs,
							rerun: false,
							seen: created.setup_reported_at,
						},
					}),
			},
		},
	}
}

const decodeNamespace = Schema.decodeUnknownSync(AwsMetricNamespace)

const seededAws = (model: Model, seed: AwsSeed): Model => {
	const card = model.awsCard
	const status = fold(
		model.statuses.aws,
		(data): V2AwsIntegration | null => data,
		() => null,
	)
	const flowConnection = status?.connections.at(-1) ?? null
	const flowId = flowConnection?.id ?? null
	const edited = seed.selection !== undefined || seed.metricsError !== undefined
	return {
		...model,
		awsCard: {
			...card,
			isAdding: seed.isAdding === true,
			accountId: Field.init(seed.accountId ?? ""),
			isCreating: seed.isCreating === true,
			createError: seed.createError ?? null,
			newModules: seed.newModules ?? [],
			flowId: seed.isMadeLoading === true ? PENDING.id : null,
			...(seed.isSetupOpen === true &&
				flowId !== null && {
					setupId: flowId,
					setup: { key: "setup", data: AsyncData.Success({ data: SETUP }) },
				}),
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
		},
	}
}

export const foldkitFlowModel = (c: FlowCase): Model => {
	const model = foldkitModelOf({ integration: c.integration, statuses: c.statuses })
	const scraped = c.scrape === undefined ? model : seededScrape(model, c.scrape)
	const planetscaled = c.planetscale === undefined ? scraped : seededPlanetscale(scraped, c.planetscale)
	const gcped = c.gcp === undefined ? planetscaled : seededGcp(planetscaled, c.gcp)
	return c.aws === undefined ? gcped : seededAws(gcped, c.aws)
}

const context = (c: FlowCase) => ({ hasAddedTarget: c.hasAddedTarget === true })

beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("connect flow baselines", () => {
	it.each(FLOW_STATES)("draws %s", async (name, c) => {
		const model = foldkitFlowModel(c)
		const html = await foldkitHtml((h: HtmlBuilder<Message>) =>
			flowView(h, model, c.integration, c.stage, "UTC"),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/flow/${name}.html`)
		await expect(
			JSON.stringify(flowOf(model, c.integration, context(c)), null, "\t"),
		).toMatchFileSnapshot(`__parity__/flow/${name}.spec.json`)
	})
})
