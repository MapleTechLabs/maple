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
import type { FlowCase, ScrapeSeed } from "./flow-states"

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

/** The spec the card reports in the case's state. */
export const flowSpecOf = (c: FlowCase): FlowSpec | null =>
	isScrapeCase(c)
		? prometheusFlowSpec({
				integration: c.integration,
				model: scrapeModelOf(c.scrape),
				targets: targetsOf(c),
				latest: c.scrape.checks?.[0] ?? null,
				hasAddedTarget: c.hasAddedTarget === true,
			})
		: null
