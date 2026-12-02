// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The error issue page's kit ports held to their Foldkit originals: the actor chip, severity
// badge, priority bars, header state chip, disclosure strip, rail field and anomaly row. The
// urgent priority square's fill is the `--priority-urgent` token now (the original's literal).
import { ActorDocument, type IssueSeverity } from "@maple/domain/http"
import { detailRailField } from "@maple/views/ui/detail-rail"
import { DetailRailField } from "@maple/views/kit/DetailRail"
import { effectUiHtml, firstDifference, foldkitHtml, parityDifference } from "@maple/views/parity/render"
import { Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { anomalyIncidentFromV2 } from "../../data/anomaly-incidents"
import { clampPriority as foldkitClamp, priorityBarsIcon } from "../../page/errors/kit/priority"
import type { SignalState } from "../../page/errors/kit/error-signal"
import { signalStateChip } from "../../page/errors/kit/state-chip"
import { anomalyRow } from "../../page/kit/anomaly-row"
import { disclosureStrip, monospaceBlock } from "../../page/kit/disclosure-strip"
import { actorChip } from "../../page/kit/issue-actor"
import { severityBadge } from "../../page/kit/issue-severity"
import { anomalyIncident, ERROR_SPIKE, RESOLVED } from "../pages/anomalies/fixture-wire"
import { AnomalyRow } from "./AnomalyRow"
import { DisclosureStrip, MonospaceBlock } from "./DisclosureStrip"
import { ActorChip } from "./IssueActor"
import { clampPriority, IssueSeverityBadge, PriorityBarsIcon, SignalStateChip } from "./IssueMarks"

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

/** The urgent square's fill was a literal in the original; the port reads the token. */
const tokenised = (html: string) => Str.replaceAll("oklch(0.70 0.18 55)", "var(--priority-urgent)")(html)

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

	it.each([0, 1, 2, 3, 4, 9, Number.NaN])("priority bars at %s", async (value) => {
		expect(clampPriority(value)).toBe(foldkitClamp(value))
		const level = clampPriority(value)
		const [want, got] = await Promise.all([
			foldkitHtml((h) => priorityBarsIcon(h, level, 12)),
			effectUiHtml((h) => PriorityBarsIcon(h, level, 12)),
		])
		expect(firstDifference(tokenised(want), got)).toBeNull()
	})

	it.each<SignalState>([
		{ kind: "incident" },
		{ kind: "investigation", investigationId: "inv_1", status: "diagnosed", confidence: "high" },
		{ kind: "workflow", state: "in_review" },
	])("state chip %#", async (state) => {
		expect(
			await parityDifference(
				(h) => signalStateChip(h, state, { onOpenInvestigation: null }),
				(h) => SignalStateChip(h, state, { onOpenInvestigation: null }),
			),
		).toBeNull()
	})

	it("disclosure strip and its block", async () => {
		expect(
			await parityDifference(
				(h) => disclosureStrip(h, { label: "Full stack trace", text: "at a (b.js:1:2)" }),
				(h) => DisclosureStrip(h, { label: "Full stack trace", text: "at a (b.js:1:2)" }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => monospaceBlock(h, "raw"),
				(h) => MonospaceBlock(h, "raw"),
			),
		).toBeNull()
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
})
