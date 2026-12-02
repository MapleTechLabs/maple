// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Button } from "@maple/views/kit/Button"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { SAVE_SHORTCUT_ATTRIBUTE, type SaveBarOptions } from "../../page/kit/save-bar"

// `SaveBar` (Effect UI), as `page/kit/save-bar`: floats while a settings tab has unsaved edits;
// Mod+S presses its Save.

export type { SaveBarOptions } from "../../page/kit/save-bar"

const PILL_BUTTON = "rounded-full before:rounded-full"

const statusOf = (count: number | undefined): string =>
	count === undefined ? "Unsaved changes" : `${count} unsaved ${count === 1 ? "change" : "changes"}`

/** Nothing while the tab is clean and not saving; a list, to spread into the tab's sections. */
export const SaveBar = <M>(h: Html.H<M>, options: SaveBarOptions<M>) => {
	const isPending = options.isPending ?? false
	if (!options.isDirty && !isPending) return []
	return [
		ActionBar(h, {
			label: "Unsaved changes",
			shape: "pill",
			className: cn("mt-6", options.className),
			leading: [
				StatusDot(h, { tone: isPending ? "neutral" : "live" }),
				Typography(h, {
					size: "sm",
					tone: "foreground",
					className: "shrink-0 whitespace-nowrap",
				}).children(isPending ? "Saving changes" : statusOf(options.changeCount)),
				...(options.context === undefined || options.context.length === 0
					? []
					: [
							Typography(h, {
								size: "sm",
								tone: "muted",
								truncate: true,
								className: "max-w-64 max-sm:hidden",
							}).children(options.context),
						]),
			],
			actions: [
				Button(h, { variant: "ghost", size: "sm", className: PILL_BUTTON, isDisabled: isPending }, [
					"Discard",
				]).on("click", options.onDiscard),
				Button(
					h,
					{
						size: "sm",
						className: PILL_BUTTON,
						isLoading: isPending,
						isDisabled: options.isSaveDisabled ?? false,
					},
					[options.saveLabel ?? "Save"],
				)
					.attrs({
						[`data-${SAVE_SHORTCUT_ATTRIBUTE}`]: "",
						"aria-keyshortcuts": "Meta+S Control+S",
					})
					.on("click", options.onSave),
			],
		}),
	]
}
