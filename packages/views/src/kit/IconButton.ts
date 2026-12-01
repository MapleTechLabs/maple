// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { IconButtonOptions as FoldkitIconButtonOptions } from "../ui/icon-button"
import { Button } from "./Button"
import { tooltipTrigger } from "./TooltipTrigger"

// `IconButton` (Effect UI): an icon-only Button that always carries a name and, by default, a
// tooltip, as `../ui/icon-button`. Chain `.on("click", message)`.

export type IconButtonOptions = Omit<FoldkitIconButtonOptions<never>, "attributes">

export const IconButton = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: IconButtonOptions,
	children: C,
) => {
	const button = Button(
		h,
		{
			size: options.size ?? "icon-sm",
			variant: options.variant ?? "ghost",
			shape: options.shape,
			isDisabled: options.isDisabled ?? false,
			className: options.className,
			slot: "icon-button",
		},
		children,
	).attrs({ "aria-label": options.label })
	return options.hasTooltip === false
		? button
		: button.attrs({
				"data-base-ui-tooltip-trigger": "",
				...tooltipTrigger(options.label, { layout: "icon-button" }),
				id: options.triggerId,
			})
}
