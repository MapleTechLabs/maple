// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A read-only section header: the chevron, the title and the tabs, no editing. Its classes match
// the dashboard page's editable header.
import { cn } from "@maple/ui/lib/utils"
import type { DashboardSection } from "@maple/widgets/dashboard"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr } from "effect"
import { ShareMessage } from "./def"

type H = Html.H<ShareMessage>

const TabBar = (h: H, section: DashboardSection, activeTabId: string) =>
	HStack(h, { gap: "1", align: "center", shrink: true, className: "overflow-x-auto" })
		.attr("role", "tablist")
		.children(
			Arr.map(section.tabs, (tab) => {
				const isActive = tab.id === activeTabId
				return h.div
					.key(tab.id)
					.class(
						cn(
							"group/tab flex shrink-0 items-center gap-1 border-b-2 px-2 py-1 text-xs",
							isActive
								? "border-primary text-foreground"
								: "border-transparent text-muted-foreground hover:text-foreground active:text-foreground",
						),
					)
					.children(
						Pressable(h, { className: "min-w-0 max-w-48 font-medium outline-none" })
							.attrs({ role: "tab", "aria-selected": isActive ? "true" : "false" })
							.on(
								"click",
								ShareMessage.ClickedSectionTab({ sectionId: section.id, tabId: tab.id }),
							)
							.children(
								Typography(h, {
									size: "xs",
									weight: "medium",
									truncate: true,
									className: "block",
								})
									.attr("title", tab.title)
									.children(tab.title),
							),
					)
			}),
		)

export type SharedSectionInputs<R> = Readonly<{
	section: DashboardSection
	activeTabId: string
	isCollapsed: boolean
	/** The active tab's grid, or `null` when it holds no widgets. */
	grid: View.Content<ShareMessage, R> | null
}>

/** One group of a shared board: a collapsed one draws its header only, so its tiles never fetch. */
export const SharedSection = <R>(
	h: H,
	{ section, activeTabId, isCollapsed, grid }: SharedSectionInputs<R>,
) => {
	const hasTabs = section.tabs.length >= 2
	return h.section
		.key(section.id)
		.class("mb-2")
		.children(
			HStack(h, { gap: "2", align: "center", className: "border-b py-2" }).children(
				section.collapsible !== false
					? IconButton(
							h,
							{
								size: "icon-xs",
								label: isCollapsed ? `Expand ${section.title}` : `Collapse ${section.title}`,
							},
							[
								Icon(h, "ChevronDownIcon", {
									className: cn(
										"transition-transform duration-150",
										isCollapsed && "-rotate-90",
									),
								}),
							],
						)
							.attr("aria-expanded", isCollapsed ? "false" : "true")
							.on(
								"click",
								ShareMessage.ClickedSectionChevron({
									sectionId: section.id,
									collapsed: !isCollapsed,
								}),
							)
					: h.div.class("size-6 shrink-0").attr("aria-hidden", "true"),
				Typography(h, { size: "sm", weight: "medium", truncate: true, className: "min-w-0" })
					.attr("title", section.title)
					.children(section.title),
				hasTabs &&
					!isCollapsed &&
					h.div.class("ml-2 min-w-0 flex-1").children(TabBar(h, section, activeTabId)),
				h.div.class(cn(hstackClass({ gap: "1" }), !hasTabs && "ml-auto")),
			),
			!isCollapsed &&
				(grid === null
					? EmptyMessage(h, { className: "px-1 py-6 text-left" }).children("This group is empty")
					: h.div.class("pt-2").children(grid)),
		)
}
