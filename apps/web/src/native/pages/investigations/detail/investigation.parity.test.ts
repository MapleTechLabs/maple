// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit investigation page drew before it was
// removed (`__parity__/<state>.html`, written by that page's own init and update from the same answers).
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { describe, expect, it, vi } from "vitest"
import { sortedClasses } from "../conversation/parity-pairs"
import {
	investigationFixtureLayer,
	investigationFixtureProps,
	investigationSeed,
	seededInvestigationPage,
} from "./fixtures"
import { investigationStates, PARITY_NOW } from "./states"

// The verdict fixture stamps its running cases from the wall clock as it loads: pin the clock first.
vi.hoisted(() => vi.useFakeTimers({ now: Date.UTC(2026, 9, 1, 12), toFake: ["Date"] }))

// The Foldkit baselines, as written.
const BASELINES: Record<string, string> = import.meta.glob("./__parity__/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

// Lint moved some type and flex classes into kit options, which reorders a class attribute's tokens:
// both sides are compared with each attribute's tokens sorted, nothing else loosened.
describe("investigation page parity", () => {
	it.each(investigationStates())("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededInvestigationPage(investigationSeed(answers, PARITY_NOW)),
			investigationFixtureProps(answers),
			investigationFixtureLayer(answers),
		)
		const baseline = BASELINES[`./__parity__/${name}.html`] ?? ""
		expect(baseline).not.toBe("")
		expect(firstDifference(sortedClasses(baseline), sortedClasses(html))).toBeNull()
	})
})
