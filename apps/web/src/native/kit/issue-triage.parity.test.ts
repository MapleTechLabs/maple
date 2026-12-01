// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { IssueSeverity, WorkflowState } from "@maple/domain/http"
import { componentHtml, foldkitHtml, parityDifference } from "@maple/views/parity/render"
import { Array as Arr, Layer } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import * as Pickers from "../../page/errors/kit/pickers"
import * as FoldkitQuickPick from "../../page/errors/kit/quick-pick"
import { investigationChip } from "../../page/errors/kit/state-chip"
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

const differenceOf = (
	foldkit: Parameters<typeof parityDifference>[0],
	effectUi: Parameters<typeof parityDifference>[1],
) => parityDifference(foldkit, effectUi)

describe("issue triage kit parity", () => {
	it.each(SEVERITIES)("severity %s: picker trigger, readout and dot", async (severity) => {
		expect(
			await differenceOf(
				(h) => Pickers.severityPickerTrigger(h, severity, "extra", { isOpen: false, onClick: null }),
				(h) =>
					SeverityPickerTrigger(h, severity, { isOpen: false, className: "extra" }).on(
						"click",
						null,
					),
			),
		).toBeNull()
		expect(
			await differenceOf(
				(h) => Pickers.severityReadout(h, severity),
				(h) => SeverityReadout(h, severity),
			),
		).toBeNull()
		expect(
			await differenceOf(
				(h) => severityDot(h, severity, "ml-1"),
				(h) => SeverityDot(h, severity, "ml-1"),
			),
		).toBeNull()
	})

	it.each(STATES)("state %s: picker trigger and readout", async (state) => {
		expect(
			await differenceOf(
				(h) => Pickers.statePickerTrigger(h, state, undefined, { isOpen: false, onClick: null }),
				(h) => StatePickerTrigger(h, state, { isOpen: false }).on("click", null),
			),
		).toBeNull()
		expect(
			await differenceOf(
				(h) => Pickers.stateReadout(h, state),
				(h) => StateReadout(h, state),
			),
		).toBeNull()
	})

	it.each([
		["investigating", null, false],
		["diagnosed", "high", true],
		["diagnosed", "low", false],
		["failed", null, true],
	] as const)("investigation chip %s (%s, compact %s)", async (status, confidence, compact) => {
		const investigation = { id: "inv_1", status, confidence }
		expect(
			await differenceOf(
				(h) => investigationChip(h, investigation, { compact, onOpen: null }),
				(h) => InvestigationChip(h, investigation, { compact, onOpen: null }),
			),
		).toBeNull()
	})
})

const foldkitQuickPick = (kind: "severity" | "state", query: string, highlighted: number | null) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		FoldkitQuickPick.view(h, {
			model: { ...FoldkitQuickPick.init(`errors-picker-${kind}-x`), query, highlighted },
			items: kind === "severity" ? Pickers.severityItems(h) : Pickers.stateItems(h, "in_progress"),
			current: kind === "severity" ? "high" : "in_progress",
			placeholder: kind === "severity" ? "Change severity…" : "Change status…",
			hotkey: kind === "severity" ? "P" : "S",
			label: kind === "severity" ? "Severity" : "Status",
			toMessage: (m) => m,
			fallbackAnchorSelector: `a[data-issue-id="x"]`,
			trigger: (attributes) =>
				kind === "severity"
					? Pickers.severityPickerTrigger(h, "high", undefined, { isOpen: true, attributes })
					: Pickers.statePickerTrigger(h, "in_progress", undefined, { isOpen: true, attributes }),
			toView: (parts) => h.span([h.Class("contents")], parts),
		}),
	)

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
		const [want, got] = await Promise.all([foldkitQuickPick(kind, "", 0), nativeQuickPick(kind)])
		expect(got).toBe(want)
	})

	it("filters as Foldkit's does", () => {
		expect(Arr.map(FoldkitQuickPick.visibleOf(severityPickItems, "hi"), (item) => item.value)).toEqual([
			"high",
		])
	})
})
