// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit /service-map page drew
// (`__parity__/<state>.html`, from `service-map.baseline.test.ts`).
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { serviceMapFixtureLayer, serviceMapFixtureModel, serviceMapFixtureProps } from "./fixtures"
import { serviceMapProbe } from "./ServiceMapPage"
import { MAP_STATES, type MapAnswers } from "./states"

const ORG = "org_parity"

/**
 * The baseline with its two intended differences taken out:
 * - The empty graph's `<style>` (its keyframes): Effect UI has no `<style>` element, so they ship in
 *   `empty-state.css`.
 * - The Infrastructure tab's `data-activation-direction`: the Foldkit baseline clicked the tab, the
 *   fixture selects it through the page Model, so the kit Tabs never saw a click to point "right".
 */
const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

const FLOW_STYLE = /<style>[^<]*<\/style>/
const CLICKED_TAB = /data-activation-direction="right"/g

const baseline = (name: string) =>
	Str.replace(
		CLICKED_TAB,
		'data-activation-direction="none"',
	)(Str.replace(FLOW_STYLE, "")(BASELINES[`./__parity__/${name}.html`] ?? ""))

const nativeHtml = (answers: MapAnswers) =>
	componentHtml(
		serviceMapProbe(serviceMapFixtureModel(answers, ORG)),
		serviceMapFixtureProps(ORG, answers.search ?? {}, answers.pinnedNamespace ?? null),
		serviceMapFixtureLayer(answers),
	)

describe("service map parity", () => {
	it.each(MAP_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		expect(firstDifference(baseline(name), await nativeHtml(answers))).toBeNull()
	})
})
