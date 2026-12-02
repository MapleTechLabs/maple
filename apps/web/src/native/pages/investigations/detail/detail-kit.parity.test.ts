// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { OrgId } from "@maple/domain"
import type { HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"
import { describe, expect, it, vi } from "vitest"
import { VERDICT_LAB_CASES } from "../../../../lab/verdict-fixture"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/investigations/detail/message"
import { init, update } from "../../../../page/investigations/detail/update"
import { provenanceCanvas, provenanceLoading } from "../../../../page/investigations/detail/view-canvas"
import { verdictCard } from "../../../../page/investigations/detail/view-verdict"
import { AppRoute } from "../../../../route"
import { held, nulls, pair } from "../conversation/parity-pairs"
import { ProvenanceCanvas, ProvenanceLoading } from "./view-canvas"
import { VerdictCard } from "./view-verdict"

// The verdict fixture stamps its running cases from the wall clock as it loads: pin the clock first.
vi.hoisted(() => vi.useFakeTimers({ now: Date.UTC(2026, 9, 1, 12), toFake: ["Date"] }))

const NOW = Date.UTC(2026, 9, 1, 12)
const context: PageContext = { orgId: OrgId.make("org_parity"), pinnedNamespace: null, timeZone: "UTC" }

/** The Foldkit page synced on a case, its pane measured so the graph is placed. */
const syncedModel = (investigation: (typeof VERDICT_LAB_CASES)[number]["investigation"]) =>
	Arr.reduce(
		[
			Message.ReadClock({ nowMs: NOW }),
			Message.SyncedInvestigation({
				orgId: context.orgId,
				id: investigation.id,
				attempt: 0,
				sync: { _tag: "Ready", investigation },
			}),
		],
		init(AppRoute.Investigation({ id: investigation.id, search: {} }), context).model,
		(model, message) => update(model, message, context).model,
	)

describe("provenance canvas parity", () => {
	it("draws every verdict case's chain", async () => {
		expect(
			await held("canvas", 
				Arr.map(VERDICT_LAB_CASES, ({ investigation }) => {
					const model = syncedModel(investigation)
					return pair(
						(h: HtmlBuilder<Message>) =>
							provenanceCanvas(h, model, investigation, "UTC") ?? h.span([], []),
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
		expect(
			await held("canvas-loading", [
				pair(
					(h: HtmlBuilder<Message>) => provenanceLoading(h),
					(h) => ProvenanceLoading(h),
				),
			]),
		).toEqual(nulls(1))
	})

	it("draws every verdict case's verdict card", async () => {
		expect(
			await held("verdict", 
				Arr.map(VERDICT_LAB_CASES, ({ investigation }) =>
					pair(
						(h) => verdictCard(h, investigation, NOW),
						(h) => VerdictCard(h, investigation, NOW),
					),
				),
			),
		).toEqual(nulls(VERDICT_LAB_CASES.length))
	})
})
