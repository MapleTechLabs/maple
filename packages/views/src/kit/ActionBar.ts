// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	ACTION_BAR_CARD,
	ACTION_BAR_CARD_STATIC,
	ACTION_BAR_PILL,
	ACTION_BAR_PILL_STATIC,
} from "../ui/action-bar.helpers"
import { Separator } from "./Display"
import { HStack, VStack } from "./Stack"

// `ActionBar` (Effect UI): the one sticky bar a form, editor or step flow pins to the bottom of
// its scroll area, as `../ui/action-bar`. `card` spans the column; `pill` is a compact centred
// float for a short status and two buttons.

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
			className: "ml-auto",
		}).children(options.actions),
	)

// One line that never wraps: the status truncates before the buttons do.
const PillRow = <M>(h: Html.H<M>, options: ActionBarOptions<M>) =>
	HStack(h, { gap: "2", align: "center" }).children(
		HStack(h, { gap: "2", align: "center", shrink: true, className: "min-w-0" }).children(
			options.leading ?? [],
		),
		Separator(h, "vertical", "ml-1 h-4 self-center bg-input"),
		HStack(h, { gap: "1", align: "center", className: "shrink-0" }).children(options.actions),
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
