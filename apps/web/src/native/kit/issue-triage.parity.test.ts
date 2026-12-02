// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The pickers' triggers, readouts and quick-pick are held to the HTML their Foldkit originals
// (`page/errors/kit/pickers`, `quick-pick`) drew before they were removed (`__parity__/triage-*.html`);
// the severity dot to its live Foldkit original, the investigation chip to the HTML its original drew
// (`__parity__/triage-investigation-*.html`).
import type { IssueSeverity, WorkflowState } from "@maple/domain/http"
import { componentHtml, effectUiHtml, parityDifference } from "@maple/views/parity/render"
import { Layer } from "effect"
import { describe, expect, it } from "vitest"
import { severityDot } from "../../page/kit/issue-severity"
import {
	InvestigationChip,
	SeverityDot,
	SeverityPickerTrigger,
	SeverityReadout,
	StatePickerTrigger,
	StateReadout,
} from "./IssueTriage"
import { QuickPick } from "./QuickPick"
import { severityPickItems, statePickItems } from "./issue-pick-items"

const SEVERITIES: ReadonlyArray<IssueSeverity | null> = ["critical", "high", "medium", "low", null]
const STATES: ReadonlyArray<WorkflowState> = ["triage", "in_progress", "done", "regressed"]

describe("issue triage kit parity", () => {
	it.each(SEVERITIES)("severity %s: picker trigger, readout and dot", async (severity) => {
		const name = severity ?? "unset"
		await expect(
			await effectUiHtml((h) =>
				SeverityPickerTrigger(h, severity, { isOpen: false, className: "extra" }).on("click", null),
			),
		).toMatchFileSnapshot(`__parity__/triage-severity-trigger-${name}.html`)
		await expect(await effectUiHtml((h) => SeverityReadout(h, severity))).toMatchFileSnapshot(
			`__parity__/triage-severity-readout-${name}.html`,
		)
		expect(
			await parityDifference(
				(h) => severityDot(h, severity, "ml-1"),
				(h) => SeverityDot(h, severity, "ml-1"),
			),
		).toBeNull()
	})

	it.each(STATES)("state %s: picker trigger and readout", async (state) => {
		await expect(
			await effectUiHtml((h) => StatePickerTrigger(h, state, { isOpen: false }).on("click", null)),
		).toMatchFileSnapshot(`__parity__/triage-state-trigger-${state}.html`)
		await expect(await effectUiHtml((h) => StateReadout(h, state))).toMatchFileSnapshot(
			`__parity__/triage-state-readout-${state}.html`,
		)
	})

	it.each([
		["investigating", null, false],
		["diagnosed", "high", true],
		["diagnosed", "low", false],
		["failed", null, true],
	] as const)("investigation chip %s (%s, compact %s)", async (status, confidence, compact) => {
		const investigation = { id: "inv_1", status, confidence }
		await expect(
			await effectUiHtml((h) => InvestigationChip(h, investigation, { compact, onOpen: null })),
		).toMatchFileSnapshot(
			`__parity__/triage-investigation-${status}-${confidence ?? "none"}-${compact}.html`,
		)
	})
})

const nativeQuickPick = (kind: "severity" | "state") =>
	componentHtml(
		QuickPick,
		{
			id: `errors-picker-${kind}-x`,
			items: kind === "severity" ? severityPickItems : statePickItems("in_progress"),
			current: kind === "severity" ? "high" : "in_progress",
			placeholder: kind === "severity" ? "Change severity…" : "Change status…",
			hotkey: kind === "severity" ? "P" : "S",
			label: kind === "severity" ? "Severity" : "Status",
			trigger:
				kind === "severity"
					? { _tag: "Severity" as const, value: "high" as const }
					: { _tag: "State" as const, current: "in_progress" as const },
			fallbackAnchorSelector: `a[data-issue-id="x"]`,
		},
		Layer.empty,
	)

describe("quick pick parity", () => {
	it.each(["severity", "state"] as const)("draws the %s picker open", async (kind) => {
		await expect(await nativeQuickPick(kind)).toMatchFileSnapshot(
			`__parity__/triage-quick-pick-${kind}.html`,
		)
	})
})
