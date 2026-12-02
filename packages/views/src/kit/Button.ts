// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { VariantProps } from "@maple/ui/lib/variants"
import { buttonLoadingIndicatorStyles, buttonVariants } from "../ui/button.styles"
import { LoaderIcon } from "../ui/control-icons"
import { spinnerStyles } from "../ui/spinner.styles"
import { IconTree } from "./IconTree"

// `Button` and `LinkButton` (Effect UI): `../ui/button`'s look. The builder comes back, so the
// caller chains its handler: `Button(h, { variant: "outline" }, [label]).on("click", Clicked())`.

export type ButtonOptions = VariantProps<typeof buttonVariants> &
	Readonly<{
		className?: string | undefined
		type?: "button" | "submit" | undefined
		isLoading?: boolean | undefined
		isDisabled?: boolean | undefined
		/** `data-slot`; wrappers (IconButton, TooltipTrigger) override Button's own. */
		slot?: string | undefined
		/** `2xs`: a small button whose label sits on the 2xs step at every breakpoint. */
		textSize?: "2xs" | undefined
		/** `normal` for a picker trigger whose label reads as a value, not an action. */
		weight?: "normal" | undefined
		/** Floats over content (the chat's jump button): the page background and the raised shadow. */
		isFloating?: boolean | undefined
		/** A page's one call to action (onboarding's Create): a title-size semibold label. */
		isProminent?: boolean | undefined
		/** A popover trigger that keeps the strong fill while its popup is open. */
		isOpenFilled?: boolean | undefined
		/** An outline button drawn in the primary border, for a call that is ready (a claim). */
		isAccented?: boolean | undefined
	}>

// Every variant dims to the same 64% when disabled; a loading button stays solid so its spinner shows.
const STATE_CLASSES = "disabled:opacity-64 data-loading:disabled:opacity-100"

const buttonClasses = (
	options: VariantProps<typeof buttonVariants> &
		Readonly<{
			className?: string | undefined
			weight?: "normal" | undefined
			isFloating?: boolean | undefined
			textSize?: "2xs" | undefined
			isProminent?: boolean | undefined
			isOpenFilled?: boolean | undefined
			isAccented?: boolean | undefined
		}>,
) =>
	cn(
		buttonVariants({
			size: options.size,
			variant: options.variant,
			mono: options.mono,
			shape: options.shape,
		}),
		STATE_CLASSES,
		options.isOpenFilled === true && "data-[popup-open]:bg-surface-strong",
		options.className,
		options.isAccented === true && "border-primary",
		options.isProminent === true && "text-title font-semibold",
		options.weight === "normal" && "font-normal",
		options.isFloating === true && "bg-background shadow-raised",
		options.textSize === "2xs" && "text-2xs sm:text-2xs",
	)

/** The Button: variant and size classes and a loading spinner after the children. */
export const Button = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: ButtonOptions,
	children: C,
) => {
	const isLoading = options.isLoading ?? false
	return h.button
		.attrs({
			type: options.type ?? "button",
			class: buttonClasses(options),
			"aria-busy": isLoading ? "true" : undefined,
			"aria-disabled": isLoading ? "true" : undefined,
			"data-loading": isLoading ? "" : undefined,
			"data-slot": options.slot ?? "button",
		})
		.disabled(isLoading || (options.isDisabled ?? false))
		.children(
			children,
			isLoading &&
				IconTree(h, LoaderIcon, "LoaderIcon", {
					// The loader's graded spokes vanish on a solid fill; draw every spoke in the button's foreground.
					className: cn(
						spinnerStyles,
						buttonLoadingIndicatorStyles,
						"opacity-100 [&_[opacity]]:opacity-100",
					),
				}).attrs({ "aria-hidden": "true", "data-slot": "button-loading-indicator" }),
		)
}

/** The button classes on an anchor, which the router follows. */
export const LinkButton = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Omit<ButtonOptions, "type" | "isLoading" | "isDisabled"> & Readonly<{ href: string }>,
	children: C,
) =>
	h.a
		.attrs({ class: buttonClasses(options), "data-slot": options.slot ?? "button", href: options.href })
		.children(children)
