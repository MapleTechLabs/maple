import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { button } from "./button"
import { tooltipTrigger } from "./tooltip-host"
import { type IconButtonBaseOptions } from "./icon-button.helpers"
export { type IconButtonBaseOptions } from "./icon-button.helpers"

export type IconButtonOptions<Message> = IconButtonBaseOptions &
	Readonly<{
		attributes?: ReadonlyArray<Attribute<Message> | ChildAttribute>
	}>

/** An icon-only Button that always carries a name and, by default, a tooltip. */
export const iconButton = <Message>(
	h: HtmlBuilder<Message>,
	options: IconButtonOptions<Message>,
	children: ReadonlyArray<Html | string>,
): Html =>
	button(
		h,
		{
			size: options.size ?? "icon-sm",
			variant: options.variant ?? "ghost",
			shape: options.shape,
			isDisabled: options.isDisabled ?? false,
			className: options.className,
			slot: "icon-button",
			attributes: [
				h.AriaLabel(options.label),
				...(options.hasTooltip === false
					? []
					: [
							h.DataAttribute("base-ui-tooltip-trigger", ""),
							...tooltipTrigger(h, options.label, { layout: "icon-button" }),
							...(options.triggerId === undefined ? [] : [h.Id(options.triggerId)]),
						]),
				...(options.attributes ?? []),
			],
		},
		children,
	)
