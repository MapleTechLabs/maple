// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { IconName } from "../../ui/icon.helpers"
import { Button } from "../Button"
import { Separator } from "../Display"
import { Icon } from "../Icon"
import { HStack } from "../Stack"
import { tooltipTrigger } from "../TooltipTrigger"

// The depth controls (Effect UI), shared by the Timeline and the Waterfall, as
// `../../traces/depth-controls`.

export type DepthControlsOptions<M> = Readonly<{
	onCollapseOneLevel: M
	onExpandOneLevel: M
	onCollapseAll: M
	onExpandAll: M
	/** Base UI `useId`s of the four tooltip triggers, in order. */
	triggerIds: readonly [string, string, string, string]
	/** Only the Timeline binds E / ⇧E, so only it advertises them. */
	showShortcuts?: boolean | undefined
}>

const DepthButton = <M>(
	h: Html.H<M>,
	name: IconName,
	label: string,
	onClick: M,
	triggerId: string,
	shortcut?: string,
) =>
	Button(
		h,
		{
			variant: "ghost-muted",
			size: "sm",
			className: "h-5 w-6 rounded-xs p-0 pointer-coarse:h-7 pointer-coarse:w-8",
			slot: "tooltip-trigger",
		},
		[Icon(h, name, { size: 12 })],
	)
		.attrs({
			"aria-label": label,
			"data-base-ui-tooltip-trigger": "",
			id: triggerId,
			// Below, so the tab strip above does not cover it.
			...tooltipTrigger(shortcut === undefined ? label : `${label} (${shortcut})`, { side: "bottom" }),
		})
		.on("click", onClick)

export const DepthControls = <M>(h: Html.H<M>, options: DepthControlsOptions<M>) => {
	const showShortcuts = options.showShortcuts ?? false
	return HStack(h, { align: "center", className: "gap-px rounded-md bg-surface-well p-px" }).children(
		DepthButton(
			h,
			"MinusIcon",
			"Collapse one level",
			options.onCollapseOneLevel,
			options.triggerIds[0],
			showShortcuts ? "⇧E" : undefined,
		),
		DepthButton(
			h,
			"PlusIcon",
			"Expand one level",
			options.onExpandOneLevel,
			options.triggerIds[1],
			showShortcuts ? "E" : undefined,
		),
		Separator(h, "vertical", "mx-0.5 h-3.5"),
		DepthButton(h, "SquareMinusIcon", "Collapse all", options.onCollapseAll, options.triggerIds[2]),
		DepthButton(h, "SquarePlusIcon", "Expand all", options.onExpandAll, options.triggerIds[3]),
	)
}
