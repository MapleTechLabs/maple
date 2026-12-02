// Baselines: the Foldkit connect flow part way through a step (`flow-states.ts`), its HTML and the spec it
// answers, written while `page/integrations`' flow views still render.
import { foldkitHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import * as Field from "@maple/views/ui/field"
import * as Select from "@maple/views/ui/select"
import { ScrapeTargetId } from "@maple/domain/http"
import { Effect, Schema } from "effect"
import { AsyncData } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import { beforeAll, describe, expect, it } from "vitest"
import { flowOf } from "../../../../page/integrations/flow"
import type { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { flowView } from "../../../../page/integrations/view-flow"
import { foldkitModelOf } from "../../integrations/detail/foldkit-model"
import { PS_ORGANIZATIONS } from "../../integrations/providers/planetscale-states"
import { FLOW_STATES, type FlowCase, type PlanetscaleSeed, type ScrapeSeed } from "./flow-states"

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

export const foldkitFlowModel = (c: FlowCase): Model => {
	const model = foldkitModelOf({ integration: c.integration, statuses: c.statuses })
	const scraped = c.scrape === undefined ? model : seededScrape(model, c.scrape)
	return c.planetscale === undefined ? scraped : seededPlanetscale(scraped, c.planetscale)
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
