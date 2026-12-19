import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@maple/views/kit/Breadcrumb"
import { LinkButton } from "@maple/views/kit/Button"
import { Separator } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { SidebarTrigger } from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import type { NoCardTrial } from "../kit/billing/plan-gating"
import { platformMeta } from "../pages/sources/model/kit/platforms"
import { AppRoute, hrefOf } from "../route"
import type { SourceLink } from "../root/shell/source-link"
import type { BreadcrumbEntry } from "../breadcrumb"

// The app's top bar (Effect UI), as `shell/view-topbar`: the sidebar toggle, the page's trail, and
// on the right the trial chip, the onboarding checklist, Connect, the page's rail triggers, its
// source and its own actions. The checklist, Connect and the triggers are the parent's slots.

export interface TopbarInputs<M, R = never> {
	readonly isSidebarOpen: boolean
	readonly onToggleSidebar: M
	readonly breadcrumbs: ReadonlyArray<BreadcrumbEntry>
	/** Clerk: the running no-card trial, shown as a chip until a card is added. */
	readonly trial: NoCardTrial | null
	/** Where the page's data comes from (`shell/source-link`). */
	readonly sourceLink: SourceLink | null
	/** Clerk only: the onboarding checklist pill. */
	readonly checklist: View.Content<M, R> | null
	/** The ingest endpoint, keys and MCP popover; `null` where the page draws its own. */
	readonly connect: View.Content<M, R> | null
	/** Below `lg`, one per rail the page renders. */
	readonly railTriggers: ReadonlyArray<View.Content<M, R>>
	readonly pageActions: View.Content<M, R> | null
}

const CRUMB_LABEL = "block max-w-[40ch] truncate"

const Crumb = <M>(h: Html.H<M>, entry: BreadcrumbEntry, className?: string) =>
	BreadcrumbItem(h, { className: cn("min-w-0", className), title: entry.label }).children(
		entry.href === undefined
			? BreadcrumbPage(h, CRUMB_LABEL).children(entry.label)
			: BreadcrumbLink(h, { className: CRUMB_LABEL, href: entry.href }).children(entry.label),
	)

/** The no-card trial's days left, linked to billing, where the card is added. */
const TrialChip = <M>(h: Html.H<M>, trial: NoCardTrial) =>
	LinkButton(
		h,
		{
			href: hrefOf(AppRoute.Settings({ search: { tab: "billing" } })),
			size: "xs",
			variant: "outline",
			className: "tabular-nums max-sm:hidden",
		},
		[
			trial.daysRemaining <= 1 ? "Trial · last day" : `Trial · ${trial.daysRemaining}d left`,
			" · Add card",
		],
	)

/** An outline button with the source's platform icon and name, as `sourceLinkButton`. */
export const SourceLinkButton = <M>(h: Html.H<M>, link: SourceLink) =>
	LinkButton(h, { size: "sm", variant: "outline", href: link.href, className: "max-w-56" }, [
		Icon(h, link.source === null ? "ConnectionIcon" : platformMeta(link.source.platform).icon),
		Typography(h, { truncate: true }).children(link.label),
	]).attrs({ title: `Source: ${link.label}` })

/** A lone crumb that repeats the page's `<h1>`, so it is kept for screen readers only. */
const isTitleOnly = (breadcrumbs: ReadonlyArray<BreadcrumbEntry>): boolean =>
	breadcrumbs.length === 1 && breadcrumbs[0]?.isPageHeading === true

export const Topbar = <M, R = never>(h: Html.H<M>, inputs: TopbarInputs<M, R>) => {
	const { breadcrumbs } = inputs
	const titleOnly = isTitleOnly(breadcrumbs)
	return HStack(h, {
		gap: "2",
		align: "center",
		as: "header",
		// The inset panel's 1px top border pushes this bar down a pixel; one pixel shorter keeps its row
		// centre and bottom rule level with the sidebar's org switcher.
		className: "h-12 shrink-0 border-b px-(--page-gutter) md:h-[calc(--spacing(12)-1px)]",
	})
		.attrs({ "data-slot": "app-topbar" })
		.children(
			SidebarTrigger(h, {
				state: inputs.isSidebarOpen ? "expanded" : "collapsed",
				className: "-ml-1",
			}).on("click", inputs.onToggleSidebar),
			!titleOnly && Separator(h, "vertical", "mr-2 h-4"),
			Breadcrumb(h, "min-w-0 flex-1").children(
				BreadcrumbList(h, titleOnly ? "sr-only" : "flex-nowrap").children(
					// Phones keep only the page's own crumb; its heading below names the rest.
					Arr.flatMap(breadcrumbs, (entry, index) => [
						...(index > 0 ? [BreadcrumbSeparator(h, "shrink-0 max-sm:hidden")] : []),
						Crumb(
							h,
							entry,
							index < Num.decrement(breadcrumbs.length) ? "max-sm:hidden" : undefined,
						),
					]),
				),
			),
			HStack(h, { gap: "2", align: "center", className: "ml-auto shrink-0" }).children(
				inputs.trial !== null && TrialChip(h, inputs.trial),
				inputs.checklist,
				inputs.connect,
				...inputs.railTriggers,
				inputs.sourceLink !== null && SourceLinkButton(h, inputs.sourceLink),
				inputs.pageActions,
			),
		)
}
