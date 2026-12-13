// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The report an investigation's Chat and Transcript tabs lead with until the thread's own
 * `submit_diagnosis` turn lands. Its action rows open the card's own sheet from local state.
 */
import { TraceId } from "@maple/domain"
import type { AiTriageResult } from "@maple/domain/http"
import type { V2Investigation } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { classifyAction } from "@maple/web-data/investigations/action-target"
import type { ActionNodeData } from "@maple/web-data/investigations/provenance-graph"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { CONFIDENCE_TONE, ReportCardShell } from "../../../kit/InvestigationMarks"
import { ACTION_GLYPH } from "./view-canvas"
import type { TipTrigger } from "./view-evidence"
import { ActionSheet, EvidenceTile, REPORT_SHEET_ID, shownEvidence } from "./view-sheets"

type Report = NonNullable<V2Investigation["report"]>

const decodeTraceId = Schema.decodeUnknownOption(TraceId)

/** A thread's `submit_diagnosis` report in the investigation's shape (trace ids branded, invalid ones dropped). */
export const reportOfDiagnosis = (report: AiTriageResult): Report => ({
	...Option.match(Option.fromUndefinedOr(report.headline), {
		onNone: () => undefined,
		onSome: (headline) => ({ headline }),
	}),
	...Option.match(Option.fromUndefinedOr(report.severityAssessment), {
		onNone: () => undefined,
		onSome: (severityAssessment) => ({ severityAssessment }),
	}),
	...Option.match(Option.fromUndefinedOr(report.ruledOut), {
		onNone: () => undefined,
		onSome: (ruledOut) => ({ ruledOut }),
	}),
	...Option.match(Option.fromUndefinedOr(report.unchecked), {
		onNone: () => undefined,
		onSome: (unchecked) => ({ unchecked }),
	}),
	summary: report.summary,
	suspectedCause: report.suspectedCause,
	affectedScope: report.affectedScope,
	suggestedActions: report.suggestedActions,
	confidence: report.confidence,
	evidence: Arr.map(report.evidence, (item) => ({
		traceIds: Arr.flatMap(item.traceIds, (id) => Option.toArray(decodeTraceId(id))),
		logPatterns: item.logPatterns,
		relatedServices: item.relatedServices,
		note: item.note,
	})),
})

/** The report's actions as the card routes them: by the affected scope alone. */
export const reportActions = (report: Report): ReadonlyArray<ActionNodeData> =>
	Arr.map(report.suggestedActions, (text, index) => ({
		index,
		ordinal: Str.padStart(2, "0")(String(Num.increment(index))),
		text,
		...classifyAction(text, { scope: report.affectedScope }),
		promise:
			index === Num.decrement(report.suggestedActions.length) ? "PULL REQ · SOON" : "AUTOFIX · SOON",
	}))

export type ReportCardOptions<M> = Readonly<{
	/** The action the card's sheet shows, from the page's local state. */
	openIndex: number | null
	isSheetOpen: boolean
	onAction: (index: number) => M
	onCloseSheet: M
	/** The focused handoff for one action's text, or `null` with none. */
	handoffFor: (actionText: string) => View.Content<M> | null
	trigger: TipTrigger
}>

const ActionRow = <M>(h: Html.H<M>, action: ActionNodeData, onClick: M) => {
	const glyph = ACTION_GLYPH[action.kind]
	return h.li.key(action.text).children(
		Pressable(h, {
			className:
				"-mx-2 flex w-[calc(100%+1rem)] items-start gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
		})
			.on("click", onClick)
			.children(
				HStack(h, {
					align: "center",
					justify: "center",
					as: "span",
					className:
						"mt-px size-5 shrink-0 rounded-md bg-muted text-2xs tabular-nums text-muted-foreground",
				}).children(String(Num.increment(action.index))),
				Icon(h, glyph.icon, { size: 14, className: "mt-1 shrink-0 text-muted-foreground" }).attr(
					"aria-label",
					glyph.label,
				),
				h.span.class("min-w-0 flex-1 text-sm leading-relaxed text-foreground").children(action.text),
				Icon(h, "ChevronRightIcon", { size: 14, className: "mt-1 shrink-0 text-foreground-faint" }),
			),
	)
}

export const DiagnosisReportCard = <M>(h: Html.H<M>, report: Report, options: ReportCardOptions<M>) => {
	const evidence = shownEvidence(report)
	const actions = reportActions(report)
	const open = Option.getOrNull(
		Arr.findFirst(actions, (candidate) => candidate.index === options.openIndex),
	)
	return ReportCardShell(h).children(
		h.header
			.class("space-y-1.5")
			.children(
				HStack(h, { gap: "1.5" }).children(
					Icon(h, "PulseIcon", { className: "size-3.5 text-muted-foreground" }),
					Eyebrow(h, { variant: "label" }, ["AI Diagnosis"]),
					Typography(h, { tone: "faint" }).children("·"),
					h.span
						.class(`text-2xs font-medium capitalize ${CONFIDENCE_TONE[report.confidence] ?? ""}`)
						.children(report.confidence, " confidence"),
				),
				Heading(h, { level: 3, variant: "title", leading: "snug" }).children(report.suspectedCause),
				Typography(h, { size: "sm", tone: "muted", as: "p", className: "leading-relaxed" }).children(
					report.summary,
				),
			),
		report.affectedScope
			? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					Typography(h, { tone: "foreground", weight: "medium" }).children("Scope:"),
					" ",
					report.affectedScope,
				)
			: null,
		evidence.length === 0
			? null
			: h.section.class("space-y-2").children(
					Eyebrow(h, { variant: "label", as: "h4" }, ["Evidence"]),
					Arr.map(evidence, (item, index) =>
						EvidenceTile(
							h,
							item,
							index,
							"card",
							options.trigger,
							"space-y-1.5 rounded-md bg-surface-sunken p-3",
						),
					),
				),
		actions.length === 0
			? null
			: h.section
					.class("space-y-2")
					.children(
						Eyebrow(h, { variant: "label", as: "h4" }, ["Recommended actions"]),
						h.ol
							.class("space-y-1")
							.children(
								Arr.map(actions, (action) =>
									ActionRow(h, action, options.onAction(action.index)),
								),
							),
					),
		ActionSheet(h, {
			id: REPORT_SHEET_ID,
			isOpen: options.isSheetOpen,
			onClose: options.onCloseSheet,
			isTitledWhenEmpty: false,
			content:
				open === null
					? null
					: {
							dialogId: REPORT_SHEET_ID,
							action: open,
							report,
							handoff: options.handoffFor(open.text),
							trigger: options.trigger,
						},
		}),
	)
}
