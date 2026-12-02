import { cn } from "@maple/ui/lib/utils"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { separator } from "./display"
import { hstack, vstack } from "./stack"
import { ACTION_BAR_PILL, ACTION_BAR_CARD } from "./action-bar.helpers"
export { ACTION_BAR_PILL, ACTION_BAR_CARD } from "./action-bar.helpers"

// `ActionBar`: the one sticky bar a form, editor or step flow pins to the bottom of its scroll area:
// a floating card, so it reads the same in a page, a capped settings column and a sheet.

export type ActionBarOptions<M> = Readonly<{
	/** The landmark's name ("Unsaved changes", "Rule actions"). */
	label: string
	/** Status or context on the left (a dirty dot, a hint, Back). */
	leading?: ReadonlyArray<Html>
	/** Buttons on the right, primary last. */
	actions: ReadonlyArray<Html>
	/** A full-width line above the row, such as a save failure. Card only. */
	notice?: ReadonlyArray<Html>
	/**
	 * `card` spans the column (step flows, editors with Back and a notice). `pill` is a compact,
	 * centred float for a short status and two buttons (the save bar).
	 */
	shape?: "card" | "pill"
	as?: "section" | "footer"
	/** Layout only: margins and the sticky offset when the scroll area pads its edge. */
	className?: string
	attributes?: ReadonlyArray<Attribute<M>>
}>

const cardRow = <M>(h: HtmlBuilder<M>, options: ActionBarOptions<M>): Html =>
	hstack(h, { gap: "4", align: "center", justify: "between", wrap: true }, [
		hstack(h, { gap: "2", align: "center", shrink: true }, [...(options.leading ?? [])]),
		// The buttons wrap onto a second line on a narrow screen rather than run past the edge.
		hstack(
			h,
			{ gap: "1.5", align: "center", wrap: true, justify: "end", shrink: true, className: "ml-auto" },
			options.actions,
		),
	])

// One line that never wraps: the status gives way (it truncates) before the buttons do.
const pillRow = <M>(h: HtmlBuilder<M>, options: ActionBarOptions<M>): Html =>
	hstack(h, { gap: "2", align: "center" }, [
		hstack(h, { gap: "2", align: "center", shrink: true, className: "min-w-0" }, [
			...(options.leading ?? []),
		]),
		// The rule takes the pill's border tone (`border` vanishes on the lifted dark fill) and extra room on
		// its left, since the ghost button's padding already sits on its right.
		separator(h, "vertical", "ml-1 h-4 self-center bg-input"),
		hstack(h, { gap: "1", align: "center", className: "shrink-0" }, options.actions),
	])

export const actionBar = <M>(h: HtmlBuilder<M>, options: ActionBarOptions<M>): Html => {
	const isPill = options.shape === "pill"
	const attributes = [h.AriaLabel(options.label), ...(options.attributes ?? [])]
	const row = isPill ? pillRow(h, options) : cardRow(h, options)
	const children =
		isPill || options.notice === undefined || options.notice.length === 0
			? [row]
			: [vstack(h, { gap: "2", className: "pt-1" }, [...options.notice, row])]
	return vstack(
		h,
		{
			as: options.as ?? "section",
			className: cn(isPill ? ACTION_BAR_PILL : ACTION_BAR_CARD, options.className),
			attributes,
		},
		children,
	)
}
