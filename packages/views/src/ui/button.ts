import { cn } from "@maple/ui/lib/utils"
import { buttonLoadingIndicatorStyles, buttonVariants } from "./button.styles"
import { spinnerStyles } from "./spinner.styles"
import type { VariantProps } from "@maple/ui/lib/variants"
import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { LoaderIcon } from "./control-icons"
import { iconNode } from "./icon-node"

// The Button: variant and size classes, attributes and a loading spinner.
// `linkButton` draws the same look on an anchor, for an action that navigates.

export type ButtonOptions<Message> = VariantProps<typeof buttonVariants> &
	Readonly<{
		className?: string | undefined
		type?: "button" | "submit" | undefined
		isLoading?: boolean | undefined
		isDisabled?: boolean | undefined
		/** `data-slot`; wrappers (IconButton, TooltipTrigger) override Button's own. */
		slot?: string | undefined
		attributes?: ReadonlyArray<Attribute<Message> | ChildAttribute> | undefined
	}>

// Every variant dims to the same 64% when disabled; a loading button stays solid so its spinner shows.
const STATE_CLASSES = "disabled:opacity-64 data-loading:disabled:opacity-100"

const buttonClasses = (
	options: VariantProps<typeof buttonVariants> & Readonly<{ className?: string | undefined }>,
) =>
	cn(
		buttonVariants({
			size: options.size,
			variant: options.variant,
			mono: options.mono,
			shape: options.shape,
		}),
		STATE_CLASSES,
		options.className,
	)

/** The Button: variant and size classes, attributes and a loading spinner. */
export const button = <Message>(
	h: HtmlBuilder<Message>,
	options: ButtonOptions<Message>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const isLoading = options.isLoading ?? false
	return h.button(
		[
			h.Type(options.type ?? "button"),
			h.Class(buttonClasses(options)),
			...(isLoading ? [h.AriaBusy(true), h.AriaDisabled(true), h.DataAttribute("loading", "")] : []),
			h.DataAttribute("slot", options.slot ?? "button"),
			...(isLoading || (options.isDisabled ?? false) ? [h.Disabled(true)] : []),
			...(options.attributes ?? []),
		],
		[
			...children,
			...(isLoading
				? [
						iconNode(h, LoaderIcon, "LoaderIcon", {
							// The loader's graded spokes vanish on a solid fill; draw every spoke in the button's foreground.
							className: cn(
								spinnerStyles,
								buttonLoadingIndicatorStyles,
								"opacity-100 [&_[opacity]]:opacity-100",
							),
							attributes: [
								h.AriaHidden(true),
								h.DataAttribute("slot", "button-loading-indicator"),
							],
						}),
					]
				: []),
		],
	)
}

/** The button classes on an anchor, which the router follows. */
export const linkButton = <Message>(
	h: HtmlBuilder<Message>,
	options: Omit<ButtonOptions<Message>, "type" | "isLoading" | "isDisabled"> & Readonly<{ href: string }>,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.a(
		[
			h.Class(buttonClasses(options)),
			h.DataAttribute("slot", options.slot ?? "button"),
			h.Href(options.href),
			...(options.attributes ?? []),
		],
		children,
	)
