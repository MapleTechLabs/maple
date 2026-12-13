// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list's body: its empty states, the two sections of rows, and its dialogs. */
import type * as Policy from "@maple/domain/policy"
import type { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { GatedControl } from "../../../kit/GatedControl"
import { PageDocsLink } from "../../../kit/SignalEmptyState"
import { displayName, type ImportReport, type ListDashboard, queryOf, type Search, tagsOf } from "./data"
import { ListMessage } from "./messages"

type H = Html.H<ListMessage>

export const DELETE_DIALOG_ID = "dashboard-delete-dialog"
export const IMPORT_REPORT_DIALOG_ID = "dashboard-import-report-dialog"
export const TAG_EDITOR_ID = "dashboard-tags-dialog"

/** Templates lead, a blank canvas second. */
export const FirstRunEmpty = (h: H, grants: ReadonlyArray<Policy.Permission>, isReadOnly: boolean) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "GridIcon", { size: 18 })),
			EmptyTitle(h).children("No dashboards yet"),
			EmptyDescription(h).children(
				"Templates check what your services already send, so you can start from one that will render data immediately. Or build from an empty canvas.",
			),
		),
		HStack(h, { gap: "2", justify: "center", wrap: true }).children(
			LinkButton(h, { size: "sm", href: hrefOf(AppRoute.DashboardsTemplates({ search: {} })) }, [
				"Browse templates",
			]),
			GatedControl(h, { grants }, "dashboards:edit", (isLocked) =>
				Button(h, { variant: "outline", size: "sm", isDisabled: isReadOnly || isLocked }, [
					"Create blank dashboard",
				]).on("click", ListMessage.ClickedCreate()),
			),
			PageDocsLink(h, "dashboards"),
		),
	)

/** A search or tag filter hid every dashboard. */
export const NothingMatched = (h: H, search: Search) => {
	const query = Str.trim(queryOf(search))
	const isSearching = query.length > 0
	return Empty(h, "py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "MagnifierIcon", { size: 16 })),
			EmptyTitle(h).children(
				isSearching ? `No dashboards match "${query}"` : "No dashboard carries every selected tag",
			),
			EmptyDescription(h).children(
				isSearching
					? "Search covers name, description and tags. A template might mention it."
					: "Tags combine with AND. Drop one to widen the list.",
			),
		),
		EmptyContent(h).children(
			HStack(h, { gap: "2" }).children(
				isSearching &&
					Button(h, { variant: "outline", size: "sm" }, ["Clear search"]).on(
						"click",
						ListMessage.ClickedClearSearch(),
					),
				tagsOf(search).length > 0 &&
					Button(h, { variant: "outline", size: "sm" }, ["Show all"]).on(
						"click",
						ListMessage.ClickedShowAllTags(),
					),
			),
		),
	)
}

export const NothingStarred = (h: H) =>
	Empty(h, "py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "StarIcon", { size: 16 })),
			EmptyTitle(h).children("Nothing starred on this device"),
			EmptyDescription(h).children(
				"Favorites are stored in this browser, not shared with your org. Star a dashboard to pin it to the top of the list.",
			),
		),
		Button(h, { variant: "outline", size: "sm" }, ["Show all dashboards"]).on(
			"click",
			ListMessage.ChangedScope({ scope: "all" }),
		),
	)

/** The filter readout under the toolbar: how many rows the search or tags kept. */
export const MatchLine = (h: H, matched: number, total: number) =>
	HStack(h, { gap: "2", align: "center", className: "border-y border-border py-2 text-2xs" }).children(
		Typography(h, { tone: "foreground", mono: true }).children(String(matched)),
		Typography(h, { tone: "muted" }).children("of ", String(total), " match name, description or tag"),
	)

/** "Delete “name”?", pending until the delete answers. */
export const DeleteDialog = (
	h: H,
	options: Readonly<{ pending: ListDashboard | null; isOpen: boolean; isDeleting: boolean }>,
) =>
	ConfirmDialog(h, {
		id: DELETE_DIALOG_ID,
		open: options.isOpen,
		onClose: ListMessage.RequestedCloseDeleteDialog(),
		title: ["Delete “", displayName(options.pending?.name), "”?"],
		description:
			"This dashboard belongs to the whole org: deleting it removes it for everyone, not just you. This cannot be undone. Export the JSON first if you might want it back.",
		confirmLabel: "Delete for everyone",
		isPending: options.isDeleting,
		onConfirm: ListMessage.ClickedConfirmDelete(),
	})

/** The report's summary line; a dashboard with no panels says so instead of "0 of 0". */
export const importReportSummary = (report: {
	readonly panels: number
	readonly converted: number
}): string => {
	if (report.panels === 0) return "The dashboard has no panels to convert."
	const notes = Num.subtract(report.panels, report.converted)
	const noteText =
		notes === 1
			? " 1 panel Maple cannot run yet became a note that keeps its original queries."
			: notes > 1
				? ` ${countLabel(notes, "panel")} Maple cannot run yet became notes that keep the original queries.`
				: ""
	return `${report.converted} of ${countLabel(report.panels, "panel")} converted.${noteText}`
}

/** After a Grafana import: how many panels converted, and every warning, before opening it. */
export const ImportReportDialog = (h: H, report: ImportReport | null, isOpen: boolean) =>
	report !== null &&
	ConfirmDialog(h, {
		id: IMPORT_REPORT_DIALOG_ID,
		open: isOpen,
		onClose: ListMessage.ClosedImportReport(),
		tone: "default",
		hasIcon: false,
		title: ["Imported “", displayName(report.name), "”"],
		description: importReportSummary(report),
		children:
			report.warnings.length === 0
				? []
				: [
						DividedList(h, { as: "ul", className: "max-h-72 overflow-y-auto" }).children(
							Arr.map(report.warnings, (warning) =>
								h.li
									.class("px-3 py-2")
									.children(Typography(h, { size: "sm", tone: "muted" }).children(warning)),
							),
						),
						Typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-3" }).children(
							"This list stays on the dashboard until someone dismisses it.",
						),
					],
		cancelLabel: "Close",
		confirmLabel: "Open dashboard",
		onConfirm: ListMessage.ClickedOpenImportedDashboard(),
	})

/** "All dashboards" sits under the favorites with a gap. */
export const othersHeaderClass = (hasFavorites: boolean) => cn(hasFavorites && "mt-6 pt-2")
