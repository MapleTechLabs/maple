// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The error issue page's kit ports held to their Foldkit originals: the actor chip, severity
// badge, disclosure strip, rail field and anomaly row against the live originals; the priority bars
// and header state chip to the HTML their originals drew before they were removed (`__parity__/issue-*.html`),
// with the urgent priority square reading the `--priority-urgent` token where the original wrote the colour.
import { ActorDocument, type IssueSeverity } from "@maple/domain/http"
import { detailRailField } from "@maple/views/ui/detail-rail"
import { DetailRailField } from "@maple/views/kit/DetailRail"
import { effectUiHtml, parityDifference } from "@maple/views/parity/render"
import { Schema, pipe, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { anomalyIncidentFromV2 } from "../../data/anomaly-incidents"
import type { SignalState } from "../../page/errors/kit/error-signal"
import { anomalyRow } from "../../page/kit/anomaly-row"
import { actorChip } from "../../page/kit/issue-actor"
import { severityBadge } from "../../page/kit/issue-severity"
import { anomalyIncident, ERROR_SPIKE, RESOLVED } from "../pages/anomalies/fixture-wire"
import { AnomalyRow } from "./AnomalyRow"
import { DisclosureStrip, MonospaceBlock } from "./DisclosureStrip"
import { ActorChip } from "./IssueActor"
import { clampPriority, IssueSeverityBadge, PriorityBarsIcon, SignalStateChip } from "./IssueMarks"
import { InvestigationChip } from "./IssueTriage"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/issue-kit-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

const decodeActor = Schema.decodeUnknownSync(ActorDocument)
const AGENT = decodeActor({
	id: "0199a005-0000-7000-8000-000000000001",
	type: "agent",
	userId: null,
	agentName: "triage-bot",
	model: "claude-opus",
	capabilities: [],
	lastActiveAt: null,
})

const SEVERITIES: ReadonlyArray<IssueSeverity | null> = ["critical", "high", "medium", "low", null]
const NOW = Date.UTC(2026, 9, 1, 12)

/** Out-of-range levels and non-numbers clamp to a level. */
const CLAMPED = [
	[9, 4],
	[-2, 0],
	[2.7, 2],
	[Number.NaN, 0],
] as const

describe("error issue kit parity", () => {
	it("actor chip, with an actor and without", async () => {
		expect(
			await parityDifference(
				(h) => actorChip(h, AGENT, "min-w-0"),
				(h) => ActorChip(h, AGENT, "min-w-0"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => actorChip(h, null),
				(h) => ActorChip(h, null),
			),
		).toBeNull()
	})

	it.each(SEVERITIES)("severity badge %s", async (severity) => {
		expect(
			await parityDifference(
				(h) => severityBadge(h, severity, "w-18"),
				(h) => IssueSeverityBadge(h, severity, "w-18"),
			),
		).toBeNull()
	})

	it.each(CLAMPED)("priority %s clamps to %s", (value, level) => {
		expect(clampPriority(value)).toBe(level)
	})

	it.each([0, 1, 2, 3, 4, 9, Number.NaN])("priority bars at %s", async (value) => {
		const level = clampPriority(value)
		await expect(await effectUiHtml((h) => PriorityBarsIcon(h, level, 12))).toMatchFileSnapshot(
			`__parity__/issue-priority-${value}.html`,
		)
	})

	it.each<SignalState>([
		{ kind: "incident" },
		{ kind: "investigation", investigationId: "inv_1", status: "diagnosed", confidence: "high" },
		{ kind: "workflow", state: "in_review" },
	])("state chip %#", async (state) => {
		await expect(
			await effectUiHtml((h) => SignalStateChip(h, state, { onOpenInvestigation: null })),
		).toMatchFileSnapshot(`__parity__/issue-state-chip-${state.kind}.html`)
	})

	it("disclosure strip and its block", async () => {
		await expectHeld((h) => DisclosureStrip(h, { label: "Full stack trace", text: "at a (b.js:1:2)" }))
		await expectHeld((h) => MonospaceBlock(h, "raw"))
	})

	it.each([
		["with a hint and title", { label: "Environment", hint: "in this window", title: "prod · 4" }],
		["bare", { label: "Service" }],
	] as const)("rail field %s", async (_name, options) => {
		expect(
			await parityDifference(
				(h) => detailRailField(h, options, ["value"]),
				(h) => DetailRailField(h, options).children("value"),
			),
		).toBeNull()
	})

	it.each([
		["open", {}, "default"],
		["open compact", {}, "compact"],
		["resolved", RESOLVED, "default"],
		["error spike", ERROR_SPIKE, "default"],
	] as const)("anomaly row %s", async (_name, overrides, variant) => {
		const incident = anomalyIncidentFromV2(anomalyIncident(overrides))
		const options = { incident, nowMs: NOW, timeZone: "UTC", variant }
		expect(
			await parityDifference(
				(h) => anomalyRow(h, options),
				(h) => AnomalyRow(h, options),
			),
		).toBeNull()
	})

	it.each([
		[
			{ id: "inv_1", status: "diagnosed", confidence: "high" },
			"Open investigation: Diagnosed, high confidence",
		],
		[{ id: "inv_2", status: "inconclusive", confidence: null }, "Open investigation: Inconclusive"],
		[{ id: "inv_3", status: "investigating", confidence: null }, "Open investigation: Investigating"],
		[{ id: "inv_4", status: "failed", confidence: null }, "Open investigation: Failed"],
	] as const)(
		"a compact investigation chip is a button named by its state and shown confidence",
		async (summary, name) => {
			const html = await effectUiHtml((h) =>
				InvestigationChip(h, summary, { compact: true, onOpen: null }),
			)
			expect(html).toContain(`aria-label="${name}"`)
			expect(html).toMatch(/^<button /)
		},
	)
})
