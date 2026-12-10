// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Prometheus and WarpStream in `/sources/new`'s flow (Effect UI), as `page/integrations/flow-prometheus`:
 * save an endpoint and probe it, name it, then watch the first scheduled scrape. WarpStream clusters
 * are scraped as Prometheus targets. The steps are `prometheus-flow-steps`.
 */
import type { V2ScrapeTarget, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { Array as Arr, Option, String as Str } from "effect"
import type { FlowSpec, LiveHealth } from "../../sources/connect/flow"
import { hostnameOf, isFormValid, parsedInterval, type PrometheusCardModel } from "./prometheus-model"

export type ScrapeIntegration = "prometheus" | "warpstream"

/** The target this visit saved: a save selects it, and nothing else selects one on this page. */
export const flowTargetOf = (
	model: PrometheusCardModel,
	targets: ReadonlyArray<V2ScrapeTarget>,
): V2ScrapeTarget | null =>
	model.selectedId === null
		? null
		: Option.getOrNull(Arr.findFirst(targets, (target) => target.id === model.selectedId))

export type ProbeState =
	| Readonly<{ _tag: "Idle" }>
	| Readonly<{ _tag: "Saving" }>
	| Readonly<{ _tag: "Probing" }>
	| Readonly<{ _tag: "Ok" }>
	| Readonly<{ _tag: "Failed"; error: string }>

/** Connect's status: this visit's probe answer, else what the target's own last scrape says. */
export const probeStateOf = (model: PrometheusCardModel, target: V2ScrapeTarget | null): ProbeState => {
	if (model.isSaving) return { _tag: "Saving" }
	if (target === null) return { _tag: "Idle" }
	if (model.probing.includes(target.id)) return { _tag: "Probing" }
	const probe = model.probes[target.id]
	if (probe !== undefined)
		return probe.success ? { _tag: "Ok" } : { _tag: "Failed", error: probe.error ?? "The probe failed." }
	if (target.last_scrape_error !== null) return { _tag: "Failed", error: target.last_scrape_error }
	return target.last_scrape_at === null ? { _tag: "Probing" } : { _tag: "Ok" }
}

/** Choose data's form matches what is saved, so Continue does not drop an edit. */
export const isChoiceSaved = (model: PrometheusCardModel, target: V2ScrapeTarget): boolean => {
	const form = model.form
	return (
		Str.trim(form.name.value) === target.name &&
		Str.trim(form.serviceName.value) === (target.service_name ?? "") &&
		parsedInterval(form) === target.scrape_interval_seconds
	)
}

export const scrapeLiveHealth = (
	target: V2ScrapeTarget | null,
	latest: V2ScrapeTargetCheck | null,
): LiveHealth => {
	if (target === null) return "pending"
	if (!target.enabled || (latest !== null && !latest.success)) return "attention"
	return latest === null ? "pending" : "healthy"
}

export type ScrapeFlowInputs = Readonly<{
	integration: ScrapeIntegration
	model: PrometheusCardModel
	targets: ReadonlyArray<V2ScrapeTarget>
	/** The selected target's newest scheduled check (probes are not in the history). */
	latest: V2ScrapeTargetCheck | null
	/** WarpStream targets read as Prometheus ones, so only one added in this visit counts. */
	hasAddedTarget: boolean
}>

export const prometheusFlowSpec = (inputs: ScrapeFlowInputs): FlowSpec => {
	const { model } = inputs
	const target = flowTargetOf(model, inputs.targets)
	const probe = probeStateOf(model, target)
	const isOurs = inputs.integration === "prometheus" || inputs.hasAddedTarget
	const connected = target !== null && isOurs && probe._tag === "Ok" ? hostnameOf(target.url) : null
	const choiceSaved = target !== null && isChoiceSaved(model, target)
	const chosen =
		target !== null && connected !== null && choiceSaved
			? `${target.name}, every ${target.scrape_interval_seconds} s`
			: null
	const live = scrapeLiveHealth(target, inputs.latest)
	return {
		stages: ["connect", "choose", "live"],
		connected,
		chosen,
		live,
		hint: {
			connect:
				probe._tag === "Saving" || probe._tag === "Probing"
					? "Waiting for the probe to finish."
					: probe._tag === "Failed"
						? "Continue unlocks once the probe succeeds."
						: connected === null
							? "Enter an endpoint URL to continue."
							: "Endpoint checked. Next, name it.",
			choose: model.isSaving
				? "Saving."
				: !isFormValid(model.form)
					? "Give the target a name and a 5 to 300 second interval."
					: choiceSaved
						? "Saved. Next, go live."
						: "Save your changes to continue.",
			live:
				live === "healthy"
					? "All checks passed."
					: live === "attention"
						? "The last scrape failed. Check the endpoint."
						: "Saved. Safe to leave while the first scrape runs.",
		},
	}
}
