/** The MCP tab's tool catalog: grouped by topic, searchable, the first groups open. */
import type { Html } from "effect/ui/html"
import type { McpToolCatalogEntry } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { groupMcpTools, type McpToolGroup } from "./mcp-tool-groups"
import { SettingsSection } from "../../../kit/SettingsSection"
import { failureOf } from "../../../queries/result"
import { McpTabMessage, type McpTabModel } from "./McpTab"

type H = Html.H<McpTabMessage>

const OPEN_GROUPS = 3
const PREVIEW_ROWS = 4

const toolRow = (h: H, tool: McpToolCatalogEntry) =>
	h.li
		.key(tool.name)
		.class(
			"grid grid-cols-[minmax(0,13rem)_minmax(0,1fr)_auto] items-center gap-4 py-1.5 max-sm:grid-cols-[minmax(0,1fr)_auto]",
		)
		.children(
			h.code.class("truncate font-mono text-xs font-medium text-foreground").children(tool.name),
			h.p
				.attrs({
					class: "truncate text-xs text-muted-foreground max-sm:hidden",
					title: tool.description,
				})
				.children(tool.description),
			tool.readOnly
				? Badge(h, { variant: "muted", size: "sm" }).children("Read only")
				: Badge(h, { variant: "warn", size: "sm" }).children("Writes"),
		)

const toolGroup = (h: H, group: McpToolGroup, isOpen: boolean, isShowingAll: boolean) => {
	const hidden = isShowingAll
		? 0
		: Num.ReducerMax.combine(0, Num.subtract(group.tools.length, PREVIEW_ROWS))
	const rows = hidden === 0 ? group.tools : Arr.take(group.tools, PREVIEW_ROWS)
	return CollapsibleView(
		h,
		{
			isOpen,
			onToggle: McpTabMessage.ToggledToolGroup({ groupId: group.id }),
			panelId: `mcp-tools-${group.id}-panel`,
			triggerClassName:
				"flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm hover:bg-surface-sunken active:bg-surface-sunken",
			trigger: [
				Icon(h, "ChevronRightIcon", {
					size: 14,
					className: cn(
						typographyClass({ tone: "muted", className: "shrink-0 transition-transform" }),
						isOpen && "rotate-90",
					),
				}),
				Typography(h, { weight: "medium" }).children(group.label),
				Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
					String(group.tools.length),
				),
			],
		},
		[
			h.div
				.class("px-4 pb-3 pl-10")
				.children(
					h.ul.children(Arr.map(rows, (tool) => toolRow(h, tool))),
					hidden > 0 &&
						Button(h, { variant: "ghost-muted", size: "xs", className: "-ml-2 mt-1" }, [
							"Show ",
							String(hidden),
							" more",
						]).on("click", McpTabMessage.ClickedShowAllTools({ groupId: group.id })),
				),
		],
	).key(group.id)
}

const catalog = (h: H, model: McpTabModel, tools: ReadonlyArray<McpToolCatalogEntry>) => {
	const isSearching = Str.trim(model.toolSearch) !== ""
	const groups = groupMcpTools(tools, model.toolSearch)
	return [
		h.div.class("border-b p-2").children(
			SearchInput(h, {
				id: "mcp-tools-search",
				value: model.toolSearch,
				onInput: (value) => McpTabMessage.ChangedToolSearch({ value }),
				onClear: McpTabMessage.ClickedClearToolSearch(),
				placeholder: `Search ${tools.length} tools…`,
				ariaLabel: "Search tools",
			}),
		),
		tools.length === 0
			? EmptyMessage(h, { className: "py-10 md:py-12" }).children("No tools are registered yet")
			: groups.length === 0
				? FilteredEmpty(h, {
						noun: "tools",
						description: `Nothing matches "${model.toolSearch}".`,
						onClear: McpTabMessage.ClickedClearToolSearch(),
						clearLabel: "Clear search",
						className: "py-10 md:py-12",
					})
				: h.div
						.class("divide-y")
						.children(
							Arr.map(groups, (group, index) =>
								toolGroup(
									h,
									group,
									isSearching ||
										index < OPEN_GROUPS !== model.flippedGroups.includes(group.id),
									isSearching || model.expandedGroups.includes(group.id),
								),
							),
						),
	]
}

export const toolsSection = (
	h: H,
	model: McpTabModel,
	tools: AsyncResult.AsyncResult<ReadonlyArray<McpToolCatalogEntry>, LoadFailure>,
) => {
	const failure = failureOf(tools)
	return SettingsSection(
		h,
		{
			id: "mcp-tools-heading",
			title: AsyncResult.isSuccess(tools) ? `Tools · ${tools.value.length}` : "Tools",
			description: ["What a connected client can do. Tools marked Writes change data."],
			padded: false,
		},
		AsyncResult.isSuccess(tools)
			? catalog(h, model, tools.value)
			: failure !== null
				? [
						ErrorState(h, {
							failure,
							variant: "inline",
							title: "Couldn't load the tool list",
							onRetry: McpTabMessage.ClickedRetryTools(),
							className: "px-4",
						}),
					]
				: [h.div.class("p-4").children(SkeletonList(h, { rows: 6 }))],
	)
}
