// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { VariantProps } from "@maple/ui/lib/variants"
import { toggleVariants } from "../ui/toggle.styles"

// `Toggle` (Effect UI): a two-state pressed button, alone or as a segment, as `../ui/toggle`.
// Controlled: the owner keeps `isPressed` and flips it on `onClick`.

export { segmentItemHeight } from "../ui/toggle.helpers"

export type TogglePrimitiveOptions<M> = Readonly<{
	isPressed: boolean
	isDisabled?: boolean | undefined
	onClick: M
	className: string
	slot: string
	tabIndex?: number | undefined
}>

/** The `<button>` Base UI's `Toggle` renders: `aria-pressed`, `data-pressed`, `data-disabled`. */
export const TogglePrimitive = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: TogglePrimitiveOptions<M>,
	children: C,
) => {
	const isDisabled = options.isDisabled ?? false
	const button = h.button
		.attrs({
			type: "button",
			"aria-pressed": options.isPressed ? "true" : "false",
			class: options.className,
			"data-pressed": options.isPressed ? "" : undefined,
			"data-disabled": isDisabled ? "" : undefined,
			"data-slot": options.slot,
			tabindex: String(options.tabIndex ?? 0),
		})
		.disabled(isDisabled)
		.children(children)
	return isDisabled ? button : button.on("click", options.onClick)
}

export type ToggleOptions<M> = VariantProps<typeof toggleVariants> &
	Readonly<{
		isPressed: boolean
		isDisabled?: boolean | undefined
		onClick: M
		className?: string | undefined
	}>

/** A toggle button. */
export const Toggle = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: ToggleOptions<M>,
	children: C,
) =>
	TogglePrimitive(
		h,
		{
			isPressed: options.isPressed,
			isDisabled: options.isDisabled,
			onClick: options.onClick,
			className: cn(
				toggleVariants({
					className: options.className,
					size: options.size,
					variant: options.variant,
				}),
			),
			slot: "toggle",
		},
		children,
	)
