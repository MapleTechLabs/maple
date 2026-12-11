// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Sentence cards (Effect UI), as `page/kit/sentence-card`: a form that reads top to bottom as one
 * sentence, each card a clause joined by a status rail ("When ... Alert when ... Notify ... Name").
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Card } from "@maple/views/kit/Card"
import { CardButton } from "@maple/views/kit/CardButton"
import { Separator } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { type SentenceCardStatus, sentenceCardHeadingId, sentenceCardSummaryId } from "./sentence-card"

export { sentenceCardHeadingId, sentenceCardSummaryId }

export type SentenceCardOptions<M> = Readonly<{
	/** Unique on the page; the card's element ids derive from it. */
	id: string
	/** The clause's lead word, the card's heading: "When", "Alert when", "Notify". */
	lead: string
	hint?: string | undefined
	status: SentenceCardStatus
	/** What is missing, said while `status` is `missing`. */
	issues?: ReadonlyArray<string> | undefined
	/** Blockers that are not a missing field, said as they are. */
	problems?: ReadonlyArray<string> | undefined
	/** The clause in plain words, shown while the card is closed. */
	summary: string
	isExpanded: boolean
	onExpand: M
	/** Closes an open card back to its summary (Done, or Escape); a missing card stays open. */
	onCollapse?: M | undefined
	bodyClassName?: string | undefined
}>

const panelIdOf = (id: string): string => `sentence-card-${id}-panel`
const DOT_TONE = { done: "done", missing: "warn" } as const
const LEAD_CLASS = "shrink-0 sm:w-24"

const Rail = <M>(h: Html.H<M>, status: SentenceCardStatus) =>
	VStack(h, { align: "center", className: "h-full" }).children(
		h.span
			.class("mt-[calc(--spacing(5)+1px)] grid size-4 shrink-0 place-items-center")
			.children(StatusDot(h, { tone: DOT_TONE[status], size: "lg" })),
		HStack(h, { justify: "center", grow: true, className: "mt-1.5 group-last/sentence:hidden" }).children(
			Separator(h, "vertical", undefined),
		),
	)

const ClosedCard = <M>(h: Html.H<M>, options: SentenceCardOptions<M>) =>
	Heading(h, { level: 2, variant: "section" }).children(
		CardButton(h, {
			label: `${options.lead}: ${options.summary}. Edit`,
			className: "block w-full px-4 py-3",
		})
			.attrs({
				id: sentenceCardSummaryId(options.id),
				"aria-expanded": "false",
				"aria-controls": panelIdOf(options.id),
			})
			.on("click", options.onExpand)
			.children(
				h.span
					.class(
						"grid min-h-8 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 py-1.5 sm:grid-cols-[--spacing(24)_minmax(0,1fr)_auto]",
					)
					.children(
						Typography(h, {
							size: "sm",
							weight: "semibold",
							className: "col-start-1 row-start-1",
						}).children(options.lead),
						Typography(h, {
							size: "sm",
							weight: "normal",
							className:
								"col-span-2 row-start-2 line-clamp-3 min-w-0 sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:line-clamp-1",
						}).children(options.summary),
						HStack(h, {
							gap: "1",
							align: "center",
							as: "span",
							className: "col-start-2 row-start-1 h-5 sm:col-start-3",
						}).children(
							Icon(h, "PencilIcon", { size: 12, className: "text-muted-foreground" }),
							Typography(h, { size: "xs", weight: "normal", tone: "muted" }).children("Edit"),
						),
					),
			),
	)

// A popup open over the card (a select, a menu, a chip picker) takes Escape for itself: it is read
// off the page at the keypress, the one moment the popup is certain to still be mounted.
const isPopupOpen = (): boolean =>
	typeof document !== "undefined" &&
	document.querySelector('[data-base-ui-portal]:not([data-slot^="toast"])') !== null

const OpenCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: SentenceCardOptions<M>,
	body: () => C,
) => {
	const headingId = sentenceCardHeadingId(options.id)
	const issues = options.issues ?? []
	const issueLine = Arr.join(
		[...(issues.length === 0 ? [] : [`Missing: ${Arr.join(issues, ", ")}`]), ...(options.problems ?? [])],
		". ",
	)
	const onCollapse = options.status === "missing" ? undefined : options.onCollapse
	const section = h.section.attrs({
		"aria-labelledby": headingId,
		class: "flex min-w-0 flex-col gap-4 px-4 pt-3 pb-4",
	})
	const keyed =
		onCollapse === undefined
			? section
			: section.on(
					"keydown",
					({ key }) => (key === "Escape" && !isPopupOpen() ? onCollapse : undefined),
					{
						preventDefault: true,
					},
				)
	return Card(h, "gap-0 p-0").children(
		keyed.children(
			HStack(h, {
				gap: "3",
				align: "baseline",
				wrap: true,
				className: "min-h-8 gap-y-1 pt-1.5",
			}).children(
				Heading(h, {
					level: 2,
					variant: "section",
					id: headingId,
					className: cn(LEAD_CLASS, "outline-none"),
				})
					.attr("tabindex", "-1")
					.children(options.lead),
				options.hint !== undefined &&
					Typography(h, { size: "xs", tone: "muted", as: "p", className: "min-w-0" }).children(
						options.hint,
					),
				options.status === "missing" &&
					Typography(h, { size: "xs", tone: "warning", as: "p" }).children(
						issueLine === "" ? "Required" : issueLine,
					),
			),
			h.div
				.attrs({
					id: panelIdOf(options.id),
					class: cn("flex min-w-0 flex-col gap-4", options.bodyClassName),
				})
				.children(
					...body(),
					// Last in the tab order, after the fields it closes.
					onCollapse !== undefined &&
						HStack(h, { justify: "end" }).children(
							Button(h, { variant: "outline" }, ["Done"])
								.attrs({ "aria-expanded": "true", "aria-controls": panelIdOf(options.id) })
								.on("click", onCollapse),
						),
				),
		),
	)
}

/**
 * One clause of a sentence-card form, on its rail. Open, it shows its lead and controls (`body`,
 * called only then); closed, a one-line summary that opens it on click. A missing card is always open.
 */
export const SentenceCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: SentenceCardOptions<M>,
	body: () => C,
) => {
	const isOpen = options.isExpanded || options.status === "missing"
	return h.li
		.key(options.id)
		.attrs({
			class: "group/sentence grid grid-cols-[--spacing(4)_minmax(0,1fr)] gap-x-3",
			"data-state": isOpen ? "open" : "closed",
		})
		.children(
			Rail(h, options.status),
			h.div
				.class("min-w-0 pb-4 group-last/sentence:pb-0")
				.children(isOpen ? OpenCard(h, options, body) : ClosedCard(h, options)),
		)
}

/** The sentence cards top to bottom, their rails joined into one line. */
export const SentenceChain = <M>(
	h: Html.H<M>,
	options: Readonly<{ label: string; className?: string | undefined }>,
) => h.ol.attrs({ "aria-label": options.label, class: cn("flex flex-col", options.className) })

/** One line of a sentence form, its words and inline controls wrapping together. */
export const SentenceRow = <M>(h: Html.H<M>, className?: string) =>
	h.div.class(cn("flex flex-wrap items-center gap-x-2 gap-y-2 text-sm text-foreground", className))

/** Words and their control kept together, so a wrap never strands the control. */
export const SentencePhrase = <M>(h: Html.H<M>) => h.span.class("inline-flex min-w-0 items-center gap-2")

/**
 * A sentence row with the notes that belong to it (a hint, what it was) under it. Always
 * wrapped, so a note coming or going never moves the row and remounts its controls.
 */
export const SentenceClause = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	row: View.Content<M>,
	notes: C,
) => h.div.class("flex min-w-0 flex-col gap-1.5").children(row, ...notes)

/** A titled group of sentence rows inside a card, ruled off from the one above. */
export const SentenceSection = <M>(
	h: Html.H<M>,
	options: Readonly<{ title: string; className?: string | undefined }>,
) => {
	const section = h.section.attrs({
		"aria-label": options.title,
		class: cn("flex flex-col gap-4 border-t pt-4 first:border-t-0 first:pt-0", options.className),
	})
	return <const C extends View.Children<M>>(...children: C) =>
		section.children(
			Typography(h, { size: "xs", weight: "medium", tone: "muted", as: "p" }).children(options.title),
			...children,
		)
}
