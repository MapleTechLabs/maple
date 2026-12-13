// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The proposed action's sheet: from the canvas (`?action=`) or from a thread's report card (local
 * state). The whole action, the diagnosis behind it and its evidence.
 */
import type { V2Investigation } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { ActionNodeData } from "@maple/web-data/investigations/provenance-graph"
import { LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogHeader, DialogPanel, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { CONFIDENCE_TONE } from "../../../kit/InvestigationMarks"
import { SheetDetailHeader } from "../../../kit/SheetDetailHeader"
import { ACTION_GLYPH } from "./view-canvas"
import { EvidenceChips, type TipTrigger } from "./view-evidence"

type Report = NonNullable<V2Investigation["report"]>

/** The id of the canvas's sheet, and of the report card's own. */
export const ACTION_SHEET_ID = "investigation-action-sheet"
export const REPORT_SHEET_ID = "investigation-report-sheet"

const SectionEyebrow = <M>(h: Html.H<M>, title: string) =>
	Eyebrow(h, { as: "h3", className: "block mb-0" }, [title])

const NoteText = <M>(h: Html.H<M>, note: string) =>
	Typography(h, { size: "sm", tone: "foreground", as: "p", className: "leading-relaxed" }).children(note)

/** One finding behind the diagnosis: its note and chips, on a sunken tile. */
export const EvidenceTile = <M>(
	h: Html.H<M>,
	item: Report["evidence"][number],
	index: number,
	place: "sheet" | "card",
	trigger: TipTrigger,
	className: string,
) =>
	h.div
		.key(String(index))
		.class(className)
		.children(item.note ? NoteText(h, item.note) : null, EvidenceChips(h, item, place, trigger))

/** Findings with something to show. */
export const shownEvidence = (report: Report | null) =>
	Arr.filter(
		report?.evidence ?? [],
		(item) => Boolean(item.note) || item.traceIds.length > 0 || item.logPatterns.length > 0,
	)

export type SheetContentOptions<M> = Readonly<{
	dialogId: string
	action: ActionNodeData
	report: Report | null
	/** "Do this in Claude Code", once there is a report. */
	handoff: View.Content<M> | null
	trigger: TipTrigger
}>

export const ActionSheetContent = <M>(h: Html.H<M>, options: SheetContentOptions<M>) => {
	const { action, report, dialogId } = options
	const glyph = ACTION_GLYPH[action.kind]
	const evidence = shownEvidence(report)
	return [
		SheetDetailHeader(h, {
			dialogId,
			kind: [
				HStack(h, { gap: "2", as: "span" }).children(
					Icon(h, glyph.icon, { size: 12, className: "shrink-0" }),
					"Proposed action ",
					Str.padStart(2, "0")(String(Num.increment(action.index))),
					Typography(h, { tone: "faint" }).children("·"),
					glyph.label,
				),
			],
			mono: false,
			title: [action.text],
			description: "What this proposed action asks for, and the diagnosis behind it.",
		}),
		DialogPanel(h, "sheet", dialogId, { className: vstackClass({ gap: "6" }) }).children(
			HStack(h, { gap: "2", wrap: true }).children(
				options.handoff,
				action.target === null
					? null
					: LinkButton(h, { size: "sm", href: action.target.href, className: "gap-1.5" }, [
							action.target.label,
							Icon(h, "ArrowRightIcon"),
						]),
				h.span
					.class(
						"rounded-sm border border-dashed px-2 py-1 text-3xs tracking-caption text-foreground-subtle",
					)
					.children(action.promise),
			),
			report === null
				? null
				: VStack(h, { gap: "2", as: "section" }).children(
						SectionEyebrow(h, "From the diagnosis"),
						NoteText(h, report.suspectedCause),
						h.p
							.class("flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground")
							.children(
								h.span
									.class(cn("font-medium capitalize", CONFIDENCE_TONE[report.confidence]))
									.children(report.confidence, " confidence"),
								report.affectedScope
									? [
											Typography(h, { tone: "faint" }).children("·"),
											h.span.children(report.affectedScope),
										]
									: [],
							),
					),
			evidence.length === 0
				? null
				: VStack(h, { gap: "2", as: "section" }).children(
						SectionEyebrow(h, "Evidence behind the diagnosis"),
						Arr.map(evidence, (item, index) =>
							EvidenceTile(
								h,
								item,
								index,
								"sheet",
								options.trigger,
								"flex flex-col gap-1.5 rounded-md bg-surface-sunken p-3",
							),
						),
					),
		),
	]
}

export type ActionSheetOptions<M> = Readonly<{
	id: string
	/** The action the sheet shows; `null` renders it closed (a stale `?action=` finds nothing). */
	content: SheetContentOptions<M> | null
	isOpen: boolean
	onClose: M
	/** The canvas's sheet keeps a hidden title while it has no action; the card's draws nothing. */
	isTitledWhenEmpty: boolean
}>

/** The sheet itself, opened from code; its close (button, Escape, backdrop) is `onClose`. */
export const ActionSheet = <M>(h: Html.H<M>, options: ActionSheetOptions<M>) =>
	Dialog(h, {
		key: options.id,
		props: { id: options.id, kind: "sheet", open: options.isOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				side: "right",
				size: "detail",
				hasDescription: options.content !== null,
			})?.children(
				options.content !== null
					? ActionSheetContent(h, options.content)
					: options.isTitledWhenEmpty
						? [
								DialogHeader(h, "sheet").children(
									DialogTitle(h, "sheet", options.id, "sr-only").children(
										"Proposed action",
									),
								),
							]
						: [],
			) ?? h.text(""),
	})
