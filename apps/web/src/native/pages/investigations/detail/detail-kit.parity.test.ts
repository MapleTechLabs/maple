// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { describe, expect, it, vi } from "vitest"
import { VERDICT_LAB_CASES } from "../../../../lab/verdict-fixture"
import { held, nulls, rendered } from "../conversation/parity-pairs"
import { investigationSeed } from "./fixtures"
import { ProvenanceCanvas, ProvenanceLoading } from "./view-canvas"
import { VerdictCard } from "./view-verdict"

// The verdict fixture stamps its running cases from the wall clock as it loads: pin the clock first.
vi.hoisted(() => vi.useFakeTimers({ now: Date.UTC(2026, 9, 1, 12), toFake: ["Date"] }))

const NOW = Date.UTC(2026, 9, 1, 12)
/** The page synced on a case: the clock read, the graph placed (the pane not measured). */
const syncedModel = (investigation: (typeof VERDICT_LAB_CASES)[number]["investigation"]) =>
	investigationSeed({ sync: { _tag: "Ready", investigation } }, NOW)

describe("provenance canvas parity", () => {
	it("draws every verdict case's chain", async () => {
		expect(
			await held(
				"canvas",
				Arr.map(VERDICT_LAB_CASES, ({ investigation }) => {
					const model = syncedModel(investigation)
					return rendered(
						(h) =>
							ProvenanceCanvas(h, {
								investigation,
								canvas: model.canvas,
								nowMs: model.nowMs,
								timeZone: "UTC",
							}) ?? h.span,
					)
				}),
			),
		).toEqual(nulls(VERDICT_LAB_CASES.length))
	})

	it("draws the loading ghost", async () => {
		expect(await held("canvas-loading", [rendered((h) => ProvenanceLoading(h))])).toEqual(nulls(1))
	})

	it("draws every verdict case's verdict card", async () => {
		expect(
			await held(
				"verdict",
				Arr.map(VERDICT_LAB_CASES, ({ investigation }) =>
					rendered((h) => VerdictCard(h, investigation, NOW)),
				),
			),
		).toEqual(nulls(VERDICT_LAB_CASES.length))
	})
})
