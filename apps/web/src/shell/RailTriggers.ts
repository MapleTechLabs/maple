// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { triggerId } from "@maple/views/kit/dialog.helpers"
import { filterRailTitle } from "@maple/views/kit/page-rails.helpers"
import { Option, String as Str } from "effect"
import { FILTER_SHEET_ID, RIGHT_SHEET_ID } from "../root/shell/state"

// The top bar's rail triggers below `lg` (Effect UI), as `shell/view-page-sheets`: an outline icon
// button per rail the page draws. Native pages draw the sheets themselves (`DashboardPage`'s
// `RailSheet`, sharing these ids so focus goes back to the trigger); the root only keeps which is open.

/** An outline icon-sm button that opens the sheet. */
const RailTrigger = <M>(
	h: Html.H<M>,
	options: Readonly<{ label: string; icon: "LayoutLeftIcon" | "LayoutRightIcon"; id: string; onClick: M }>,
) =>
	Button(h, { size: "icon-sm", variant: "outline" }, [Icon(h, options.icon)])
		// The sheet hands focus back here on close, as Base UI does to the element it opened from.
		.attrs({ "aria-label": options.label, id: options.id })
		.on("click", options.onClick)

/** Opens the page's filter rail; `label` names it ("Filters" by default). */
export const FilterSheetTrigger = <M>(h: Html.H<M>, label: string | null, onClick: M) =>
	RailTrigger(h, {
		label: `Open ${Str.toLowerCase(filterRailTitle(Option.fromNullishOr(label)))}`,
		icon: "LayoutLeftIcon",
		id: triggerId(FILTER_SHEET_ID),
		onClick,
	})

/** Opens the page's context rail. */
export const RightSheetTrigger = <M>(h: Html.H<M>, onClick: M) =>
	RailTrigger(h, { label: "Open context", icon: "LayoutRightIcon", id: triggerId(RIGHT_SHEET_ID), onClick })
