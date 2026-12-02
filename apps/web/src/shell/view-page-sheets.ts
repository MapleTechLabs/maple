import { String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Dialog from "@maple/views/ui/dialog"
import { pageRailSheet } from "../page/kit/page-rail-sheet"
import { button } from "@maple/views/ui/button"
import { icon } from "@maple/views/ui/icon"
import { Message } from "./message"
import type { Model } from "./model"
import {
	filterRailDescription,
	filterRailTitle,
	type LiftedRail,
	RIGHT_RAIL_DESCRIPTION,
	RIGHT_RAIL_TITLE,
} from "@maple/views/ui/page-rails"

// `PageLayout.FilterSidebar` and `RightSidebar` below `lg`: a sheet each, opened from the top bar.
// An Effect UI page's rail (`rail.isNative`) keeps this trigger, and the page draws the sheet from
// the open state the shell hands it (`PageViewInputs.openRail`).

/** An outline icon-sm button that opens the sheet. */
const railTrigger = (
	h: HtmlBuilder<Message>,
	options: Readonly<{
		label: string
		icon: "LayoutLeftIcon" | "LayoutRightIcon"
		id: string
		onClick: Message
	}>,
): Html =>
	button(
		h,
		{
			size: "icon-sm",
			variant: "outline",
			// The sheet hands focus back here on close, as Base UI does to the element it opened from.
			attributes: [h.AriaLabel(options.label), h.Id(options.id), h.OnClick(options.onClick)],
		},
		[icon(h, options.icon)],
	)

export const filterSheetTrigger = (h: HtmlBuilder<Message>, model: Model, rail: LiftedRail): Html =>
	railTrigger(h, {
		label: `Open ${Str.toLowerCase(filterRailTitle(rail.label))}`,
		icon: "LayoutLeftIcon",
		id: Dialog.triggerId(model.filterSheet.id),
		onClick: Message.ClickedOpenFilters(),
	})

export const rightSheetTrigger = (h: HtmlBuilder<Message>, model: Model): Html =>
	railTrigger(h, {
		label: "Open context",
		icon: "LayoutRightIcon",
		id: Dialog.triggerId(model.rightSheet.id),
		onClick: Message.ClickedOpenContext(),
	})

export const filterSheet = (h: HtmlBuilder<Message>, model: Model, rail: LiftedRail): Html =>
	pageRailSheet(
		h,
		{
			sheet: model.filterSheet,
			side: "left",
			title: filterRailTitle(rail.label),
			description: filterRailDescription(rail.label),
			toParentMessage: (message) => Message.GotFilterSheetMessage({ message }),
		},
		rail.children,
	)

export const rightSheet = (h: HtmlBuilder<Message>, model: Model, rail: LiftedRail): Html =>
	pageRailSheet(
		h,
		{
			sheet: model.rightSheet,
			side: "right",
			title: RIGHT_RAIL_TITLE,
			description: RIGHT_RAIL_DESCRIPTION,
			toParentMessage: (message) => Message.GotRightSheetMessage({ message }),
		},
		rail.children,
	)
