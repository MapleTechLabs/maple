// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The review sheet's loading states (Effect UI), as `page/code-review/kit/skeletons`. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { DialogHeader, DialogPanel, DialogTitle } from "@maple/views/kit/DialogView"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonSlowNoteBelow } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { vstackClass } from "@maple/views/ui/stack"
import { Array as Arr, Record as Rec } from "effect"
import { SHEET_STAT_LABELS } from "../../../../page/code-review/kit/review-sheet-sections"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { Section } from "./Parts"
import { Bar, pick, rows, TITLE_WIDTHS } from "./Skeletons"

const InlineBar = <M>(h: Html.H<M>, className: string) => Bar(h, cn("inline-block align-middle", className))

/** The CI runs list's rows: result badge, workflow, commit and duration. */
export const CiRunsSkeleton = <M>(h: Html.H<M>, isNested = false) =>
	VStack(h, { as: "ul", className: "-mx-2" })
		.attrs(isNested ? {} : { "aria-busy": "true", "aria-label": "Loading CI runs" })
		.children(
			rows(3, (index) =>
				HStack(h, { gap: "3", align: "center", as: "li", className: "h-8 px-2 py-1" }).children(
					h.span.class("w-32 shrink-0").children(Bar(h, "h-5 w-16 rounded-md")),
					h.span.class("min-w-0 flex-1").children(Bar(h, cn("h-3", pick(TITLE_WIDTHS, index)))),
					Bar(h, "h-2.5 w-14"),
					Bar(h, "h-2.5 w-10"),
				),
			),
		)

/** A finding card's frame: severity and path, then the title and a line of its body. */
const FindingCardSkeleton = <M>(h: Html.H<M>, index: number) =>
	h.li.children(
		Panel(h, { padded: "sm", className: "gap-2" }).children(
			HStack(h, { gap: "2", align: "center", as: "span", className: "h-4" }).children(
				Bar(h, "h-4 w-14 rounded-md"),
				Bar(h, "h-2.5 w-40"),
			),
			Bar(h, cn("h-3.5", pick(TITLE_WIDTHS, index))),
			Bar(h, "h-3 w-full"),
		),
	)

/** The review sheet body before the first answer: header, stat tiles and the report's sections in place. */
export const ReviewSheetSkeleton = <M>(h: Html.H<M>, id: string) => [
	DialogHeader(h, "sheet", "gap-1.5 pr-14").children(
		Bar(h, "h-3 w-24"),
		DialogTitle(h, "sheet", id, "text-title leading-tight").children(
			h.span.class("sr-only").children("Loading review"),
			Bar(h, "h-6 w-72 max-w-full"),
		),
		Bar(h, "mt-1 h-3.5 w-80 max-w-full"),
		HStack(h, { gap: "2", align: "stretch", className: "pt-1" }).children(
			Bar(h, "h-6 w-28 rounded-md"),
			Bar(h, "h-6 w-36 rounded-md"),
		),
	),
	DialogPanel(h, "sheet", id, { className: vstackClass({ gap: "6" }) }).children(
		VStack(h, { gap: "6" })
			.attrs({ "aria-busy": "true", "aria-label": "Loading review" })
			.children(
				h.div.class("relative").children(
					StatRail(h).children(
						Arr.map(Rec.values(SHEET_STAT_LABELS), (label) =>
							StatRailItem(h, {
								compact: true,
								eyebrow: label,
								value: InlineBar(h, "h-3.5 w-14"),
								className: "min-w-0 px-3 py-2.5",
								valueClassName: "text-sm",
							}),
						),
					),
					SkeletonSlowNoteBelow(h),
				),
				Section(h, "Summary", [
					VStack(h, { gap: "2" }).children(
						rows(4, (index) => Bar(h, cn("h-3", index === 3 ? "w-[45%]" : "w-full"))),
					),
				]),
				Section(h, "Issues", [
					VStack(h, { gap: "3", as: "ul" }).children(
						rows(2, (index) => FindingCardSkeleton(h, index)),
					),
				]),
				Section(h, "CI runs", [CiRunsSkeleton(h, true)]),
			),
	),
]
