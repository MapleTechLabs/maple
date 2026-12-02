// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Dialog, triggerId } from "@maple/views/kit/Dialog"
import { DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { FILTER_DRAWER_ID } from "../../page/kit/page-shell"

// Local's page shell (Effect UI), as `page/kit/page-shell` draws it: the filter rail beside a
// toolbar over the scrolling content. Below `md` the rail moves behind a Filters button; where
// the root drew a Foldkit page's drawer, a native page draws its own (`isFilterDrawerOpen`).

export type PageShellOptions<M, RS = never, RT = never> = Readonly<{
	sidebar: View.Content<M, RS>
	toolbar: View.Content<M, RT>
	/** Shown on the small-screen Filters button, so hidden filters are never invisible. */
	activeFilterCount?: number | undefined
	/** The drawer below `md`: open while the page holds it open; the rail draws inside it then. */
	isFilterDrawerOpen: boolean
	onOpenFilters: M
	onCloseFilters: M
}>

const FilterDrawer = <M, R>(h: Html.H<M>, open: boolean, onClose: M, rail: View.Content<M, R>) =>
	Dialog(h, {
		key: FILTER_DRAWER_ID,
		props: { id: FILTER_DRAWER_ID, kind: "sheet", open },
		onEmit: (event) => (event._tag === "RequestedClose" ? onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "py-3", side: "left", hasDescription: false })?.children(
				DialogTitle(h, "sheet", FILTER_DRAWER_ID, "sr-only").children("Filters"),
				h.div.class("h-full min-h-0").children(rail),
			) ?? h.text(""),
	})

export const PageShell = <M, R, RO = never, RS = never, RT = never>(
	h: Html.H<M>,
	options: PageShellOptions<M, RS, RT>,
	children: View.Content<M, R>,
	/** After the content, inside the scroll area (a sheet the page opens). */
	overlay?: View.Content<M, RO>,
) => {
	const count = options.activeFilterCount ?? 0
	// The rail is one component: it draws in the drawer while that is open, else in the aside.
	const isDrawer = options.isFilterDrawerOpen
	return h.div.attrs({ class: "flex h-full min-h-0", "data-slot": "page-body" }).children(
		h.aside
			.attrs({ class: "hidden h-full border-r py-1 md:block", "data-slot": "page-filter-sidebar" })
			.children(!isDrawer ? options.sidebar : h.text("")),
		VStack(h, { shrink: true, grow: true }).children(
			HStack(h, { className: "border-b px-4 py-2 md:hidden" }).children(
				Button(h, { variant: "outline", size: "sm", className: "gap-1.5" }, [
					Icon(h, "FilterIcon"),
					"Filters",
					count > 0 &&
						Badge(h, { variant: "live", size: "xs", className: "tabular-nums" }).children(
							String(count),
						),
				])
					// The drawer hands focus back here on close.
					.attr("id", triggerId(FILTER_DRAWER_ID))
					.on("click", options.onOpenFilters),
			),
			options.toolbar,
			h.div.class("min-h-0 flex-1 overflow-auto").children(children, overlay),
		),
		FilterDrawer(h, isDrawer, options.onCloseFilters, isDrawer ? options.sidebar : h.text("")),
	)
}
