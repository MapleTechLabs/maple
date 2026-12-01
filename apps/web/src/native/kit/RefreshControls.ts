// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Menu } from "@maple/views/kit/Menu"
import { MenuView } from "@maple/views/kit/MenuView"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { splitButtonClass } from "@maple/views/kit/SplitButton"
import { Array as Arr } from "effect"
import { formatRefreshInterval } from "../../page/kit/refresh-controls"
import { REFRESH_INTERVAL_OPTIONS } from "../../route/dashboard-controls"

// Reload joined to the auto-refresh cadence menu (Effect UI), as `page/kit/refresh-controls`. The
// menu keeps its own open state; the caller owns the cadence and hears each pick.

export type RefreshControlsOptions<M> = Readonly<{
	/** The menu's ids (`<id>-trigger`...), the Foldkit menu's `id`. */
	id: string
	/** The cadence in effect. */
	seconds: number
	/** The saved default, marked in the menu. */
	savedDefault: number | undefined
	isReloading: boolean
	onReload: M
	/** A cadence was picked, in seconds (`0` is off). */
	onPickedInterval: (seconds: number) => M
	/** Starts open (a lab state). */
	initialOpen?: boolean | undefined
}>

export const RefreshControls = <M>(h: Html.H<M>, options: RefreshControlsOptions<M>) => {
	const { seconds } = options
	const isOn = seconds > 0
	return h.div.class("flex items-center").children(
		RefreshButton(h, {
			onRefresh: options.onReload,
			isPending: options.isReloading,
			label: "Reload",
			className: splitButtonClass("lead"),
		}),
		Menu(h, {
			props: { id: options.id, align: "end", initialOpen: options.initialOpen },
			onEmit: (event) =>
				event._tag === "SelectedRadio" ? options.onPickedInterval(Number(event.value)) : undefined,
			view: (menu) =>
				MenuView(h, menu, {
					entries: [
						{
							_tag: "RadioGroup",
							label: "Auto-refresh",
							isItemLabelWrapped: true,
							items: Arr.map(REFRESH_INTERVAL_OPTIONS, (option) => ({
								value: String(option),
								label: formatRefreshInterval(option),
								isChecked: option === seconds,
								hint: options.savedDefault === option ? "default" : undefined,
							})),
						},
					],
					className: "min-w-40",
					toView: ({ trigger, withTrigger }) =>
						h.div.class("contents").children(
							withTrigger(
								trigger(
									Button(
										h,
										{
											variant: "outline",
											size: "sm",
											className: splitButtonClass("tail", "outline"),
										},
										[
											h.span
												.class(cn("tabular-nums", !isOn && "text-muted-foreground"))
												.children(formatRefreshInterval(seconds)),
											Icon(h, "ChevronDownIcon", { className: "size-3.5" }),
										],
									),
								).attrs({
									title: isOn
										? `Reloading every ${formatRefreshInterval(seconds)}`
										: "Auto-refresh is off",
									"aria-label": isOn
										? `Auto-refresh every ${formatRefreshInterval(seconds)}`
										: "Auto-refresh off",
								}),
							),
						),
				}),
		}),
	)
}
