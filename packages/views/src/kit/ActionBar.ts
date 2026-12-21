import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Separator } from "./Display"
import { HStack, VStack } from "./Stack"
// `ActionBar` (Effect UI): the one sticky bar a form, editor or step flow pins to the bottom of
// its scroll area, as `../ui/action-bar`. `card` spans the column; `pill` is a compact centred
// float for a short status and two buttons.

// The `after` strip covers the bar's offset and its shadow the scroll padding below, so rows
// scrolling past never show under the bar; a shadow adds no scroll height. A surface that is not
// `background` sets `--action-bar-backdrop`.
const ACTION_BAR_CARD_BASE =
	"z-10 mt-auto rounded-2xl border bg-popover not-dark:bg-clip-padding py-2 pe-2 ps-4 text-popover-foreground shadow-popup before:pointer-events-none before:absolute before:inset-0 before:rounded-2xl-inset before:shadow-control"

const ACTION_BAR_CARD_STATIC = `relative ${ACTION_BAR_CARD_BASE}`

const ACTION_BAR_CARD = `sticky bottom-[calc(--spacing(4)+env(safe-area-inset-bottom))] ${ACTION_BAR_CARD_BASE} after:pointer-events-none after:absolute after:-inset-x-px after:top-full after:h-4 after:bg-(--action-bar-backdrop,var(--color-background)) after:shadow-backdrop-below`

// Narrow and centred, so it never lines up with the cards and reads as one more of them. It lifts
// a step in dark (the popover barely clears the page) and takes a deeper shade, so rows scrolling
// under it stay behind it without a backdrop strip. It rises in once; reduced motion just shows it.
const ACTION_BAR_PILL_BASE =
	"z-10 mt-auto mx-auto w-fit max-w-full self-center rounded-full border border-input bg-popover py-1 pe-1 ps-3.5 text-popover-foreground shadow-float before:pointer-events-none before:absolute before:inset-0 before:rounded-full before:shadow-control dark:bg-secondary animate-in fade-in-0 slide-in-from-bottom-3 zoom-in-97 duration-300 ease-out motion-reduce:animate-none"

const ACTION_BAR_PILL_STATIC = `relative ${ACTION_BAR_PILL_BASE}`

const ACTION_BAR_PILL = `sticky bottom-[calc(--spacing(4)+env(safe-area-inset-bottom))] ${ACTION_BAR_PILL_BASE} sm:bottom-[calc(--spacing(6)+env(safe-area-inset-bottom))]`

export type ActionBarOptions<M> = Readonly<{
	/** The landmark's name ("Unsaved changes"). */
	label: string
	/** Status or context on the left. */
	leading?: ReadonlyArray<View.Content<M>> | undefined
	/** Buttons on the right, primary last. */
	actions: ReadonlyArray<View.Content<M>>
	/** A full-width line above the row, such as a save failure. Card only. */
	notice?: ReadonlyArray<View.Content<M>> | undefined
	shape?: "card" | "pill" | undefined
	/** Set false when rendered inline (such as a gallery) instead of pinned to a scroll area. */
	isSticky?: boolean | undefined
	as?: "section" | "footer" | undefined
	/** Layout only: margins and the sticky offset. */
	className?: string | undefined
}>

const CardRow = <M>(h: Html.H<M>, options: ActionBarOptions<M>) =>
	HStack(h, { gap: "4", align: "center", justify: "between", wrap: true }).children(
		HStack(h, { gap: "2", align: "center", shrink: true }).children(options.leading ?? []),
		// The buttons wrap onto a second line on a narrow screen.
		HStack(h, {
			gap: "1.5",
			align: "center",
			wrap: true,
			justify: "end",
			shrink: true,
			className: "ms-auto",
		}).children(options.actions),
	)

// One line that never wraps: the status truncates before the buttons do.
const PillRow = <M>(h: Html.H<M>, options: ActionBarOptions<M>) =>
	HStack(h, { gap: "2", align: "center" }).children(
		HStack(h, { gap: "2", align: "center", shrink: true, className: "min-w-0" }).children(
			options.leading ?? [],
		),
		Separator(h, "vertical", "ms-1 h-4 self-center bg-input"),
		HStack(h, { gap: "1.5", align: "center", className: "shrink-0" }).children(options.actions),
	)

export const ActionBar = <M>(h: Html.H<M>, options: ActionBarOptions<M>) => {
	const isPill = options.shape === "pill"
	const isSticky = options.isSticky ?? true
	const row = isPill ? PillRow(h, options) : CardRow(h, options)
	const barStyles = isPill
		? isSticky
			? ACTION_BAR_PILL
			: ACTION_BAR_PILL_STATIC
		: isSticky
			? ACTION_BAR_CARD
			: ACTION_BAR_CARD_STATIC
	return VStack(h, {
		as: options.as ?? "section",
		className: cn(barStyles, options.className),
	})
		.attr("aria-label", options.label)
		.children(
			isPill || options.notice === undefined || options.notice.length === 0
				? row
				: VStack(h, { gap: "2", className: "pt-1" }).children(options.notice, row),
		)
}
