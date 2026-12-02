// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { parityDifference } from "@maple/views/parity/render"
import { Array as Arr, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { V2ErrorIssueActor } from "@maple/domain/http/v2"
import { anomalyIncidentFromV2 } from "../../data/anomaly-incidents"
import { actorFromV2 } from "../../data/error-issues"
import { anomalyFingerprintRow, anomalySummary } from "../../page/kit/anomaly-evidence"
import { aiCardAction, aiCardNotice } from "../../page/kit/billing/ai-card-gate"
import { actorAvatar } from "../../page/kit/issue-actor"
import { seriesLegend, type SeriesLegendItem } from "../../page/kit/series-legend"
import { anomalyIncident, ANOMALY_NOW, ERROR_SPIKE } from "../pages/anomalies/fixture-wire"
import { AiCardAction, AiCardNotice } from "./AiCardGate"
import { AnomalyFingerprintRow, AnomalySummary } from "./AnomalyEvidence"
import { ActorAvatar } from "./IssueActor"
import { SeriesLegend } from "./SeriesLegend"

describe("series legend parity", () => {
	const items = [
		{ key: "a", label: "Observed", color: "red", swatch: "line" },
		{
			key: "b",
			label: "Baseline",
			value: "412 ms",
			color: "blue",
			swatch: "dashed",
			title: "The median",
		},
		{ key: "c", label: "Count", value: 12, color: "green" },
		{ key: "d", label: "Dot", color: "gray", swatch: "dot" },
		{ key: "e", value: "only a value" },
	] satisfies ReadonlyArray<SeriesLegendItem>
	it("every swatch, with and without labels, values and overflow", async () => {
		for (const options of [{}, { swatch: "dot" as const }, { maxItems: 2, className: "justify-start" }])
			expect(
				await parityDifference(
					(h) => seriesLegend(h, { items, ...options }),
					(h) => SeriesLegend(h, { items, ...options }),
				),
			).toBeNull()
	})
})

describe("AI card action parity", () => {
	it("both gates and sizes", async () => {
		for (const gate of ["trial", "no_plan"] as const)
			for (const size of ["sm", "xs"] as const)
				expect(
					await parityDifference(
						(h) => aiCardAction(h, gate, { size }),
						(h) => AiCardAction(h, gate, { size }),
					),
				).toBeNull()
	})
})

describe("AI card notice parity", () => {
	it("both gates, plain and small with a class", async () => {
		for (const gate of ["trial", "no_plan"] as const)
			for (const options of [{}, { size: "sm" as const, className: "mb-2" }])
				expect(
					await parityDifference(
						(h) => aiCardNotice(h, gate, options),
						(h) => AiCardNotice(h, gate, options),
					),
				).toBeNull()
	})
})

describe("actor avatar parity", () => {
	const actor = (type: "user" | "agent", agentName: string | null) =>
		actorFromV2(
			Schema.decodeSync(V2ErrorIssueActor)({
				id: encodePublicId(PublicIdPrefixes.actor, "0199a060-0000-7000-8000-0000000000a1"),
				type,
				user_id: null,
				agent_name: agentName,
				model: null,
				capabilities: [],
				last_active_at: null,
			}),
		)
	it("a person, an outside agent and Maple's own agent, at both sizes", async () => {
		for (const subject of [
			actor("user", null),
			actor("agent", "claude-code"),
			actor("agent", "maple-triage-agent"),
		])
			for (const size of ["sm", "md"] as const)
				expect(
					await parityDifference(
						(h) => actorAvatar(h, subject, size),
						(h) => ActorAvatar(h, subject, size),
					),
				).toBeNull()
	})
})

describe("anomaly evidence parity", () => {
	const open = anomalyIncidentFromV2(anomalyIncident())
	const spike = anomalyIncidentFromV2(anomalyIncident(ERROR_SPIKE))
	it("the summary, live and stale", async () => {
		for (const nowMs of [ANOMALY_NOW, ANOMALY_NOW + 30 * 86_400_000])
			for (const incident of [open, spike])
				expect(
					await parityDifference(
						(h) => anomalySummary(h, incident, nowMs, "UTC"),
						(h) => AnomalySummary(h, incident, nowMs, "UTC"),
					),
				).toBeNull()
	})
	it("each grouped fingerprint, linked to an issue or not", async () => {
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						Arr.map(spike.fingerprints, (fp) => anomalyFingerprintRow(h, spike, fp)),
					),
				(h) =>
					h.div.children(Arr.map(spike.fingerprints, (fp) => AnomalyFingerprintRow(h, spike, fp))),
			),
		).toBeNull()
	})
})
