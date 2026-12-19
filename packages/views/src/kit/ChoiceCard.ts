import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
// `ChoiceCard` (Effect UI): a whole card that picks an option, over a visually hidden native radio
// or checkbox, as `../ui/choice-card`. The card owns frame, hover, checked tint and focus ring;
// `className` owns its layout (direction, gap, padding).

// `ChoiceCard`: a whole card that picks an option, over a visually hidden native radio or checkbox
// (the onboarding and connect pickers). The card owns frame, hover, checked tint and focus ring;
// `className` owns its layout (direction, gap, padding).

const FRAME =
	"flex h-full rounded-md border peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-background peer-disabled:opacity-64"

const UNCHECKED =
	"border-border group-hover:border-border-strong group-active:border-border-strong group-hover:bg-surface-sunken group-active:bg-surface-sunken"

const CHECKED = "border-primary-a4 bg-primary-a1"

const CHECK_BOX = "flex size-4 shrink-0 items-center justify-center rounded-sm border"

/**
 * The 16px square a choice card draws its tick in, filled primary while checked. `drawn` is for a
 * tick drawn by stroke: the fill eases with it and the empty box firms on the card's hover.
 */
export const choiceCheckClass = (isChecked: boolean, drawn = false, className?: string | false): string =>
	cn(
		CHECK_BOX,
		drawn && "transition-opacity duration-150 motion-reduce:transition-none",
		isChecked
			? "border-primary bg-primary text-primary-foreground"
			: drawn
				? "border-input bg-background group-hover:border-border-strong group-active:border-border-strong"
				: "border-input",
		className,
	)

export type ChoiceCardOptions<M> = Readonly<{
	type: "radio" | "checkbox"
	/** The radio group's `name`. */
	name?: string | undefined
	isChecked: boolean
	isDisabled?: boolean | undefined
	/** The hidden input's `aria-label`. */
	label: string
	onChange: M
	className?: string | undefined
}>

/** The `label` comes back. */
export const ChoiceCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: ChoiceCardOptions<M>,
	children: C,
) =>
	h.label
		.class(cn("group relative", options.isDisabled === true ? "cursor-not-allowed" : "cursor-pointer"))
		.children(
			h.input
				.attrs({
					type: options.type,
					name: options.name,
					class: "peer sr-only",
					"aria-label": options.label,
				})
				.checked(options.isChecked)
				.disabled(options.isDisabled === true)
				.on("change", options.onChange),
			h.div
				.class(cn(FRAME, options.className, options.isChecked ? CHECKED : UNCHECKED))
				.children(children),
		)
