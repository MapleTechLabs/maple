// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The board's groups: a header with its tabs and options, then the active tab's grid. */
import type { DashboardDocument } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InlineRenameInput } from "@maple/views/kit/InlineRenameInput"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { Pressable } from "@maple/views/kit/Pressable"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { countLabel } from "@maple/ui/lib/format"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Number as Num, Array as Arr, Option } from "effect"
import { ViewMessage } from "./messages"

type H = Html.H<ViewMessage>
type Section = NonNullable<DashboardDocument["sections"]>[number]

/** The group or tab title being renamed, and its draft. */
export type Rename = Readonly<{ sectionId: string; tabId: string | null; draft: string }>

type EditableText = Readonly<{
	sectionId: string
	tabId: string | null
	value: string
	ariaLabel: string
	isEditable: boolean
	isFocusable: boolean
	className: string
}>

/** A span that renames on double-click, Enter or F2, else the input. */
const InlineEditableText = (h: H, rename: Rename | null, options: EditableText) => {
	if (
		options.isEditable &&
		rename !== null &&
		rename.sectionId === options.sectionId &&
		rename.tabId === options.tabId
	)
		return InlineRenameInput(h, { className: options.className })
			.attrs({ value: rename.draft, "aria-label": options.ariaLabel, autofocus: "" })
			.on("input", ({ value }) => ViewMessage.ChangedRenameDraft({ value }))
			.on("blur", ViewMessage.SubmittedRename())
			.on(
				"keydown",
				({ key }) =>
					key === "Enter"
						? ViewMessage.SubmittedRename()
						: key === "Escape"
							? ViewMessage.CancelledRename()
							: undefined,
				{ preventDefault: true },
			)
	const start = ViewMessage.StartedRename({ sectionId: options.sectionId, tabId: options.tabId })
	const span = h.span.attrs({
		class: cn(options.className, options.isEditable && "cursor-text"),
		title: options.isEditable ? `${options.value}\nDouble-click to rename` : options.value,
	})
	const editable = options.isEditable ? span.on("dblclick", start) : span
	const focusable =
		options.isEditable && options.isFocusable
			? editable
					.attrs({ tabindex: "0", role: "button", "aria-label": options.ariaLabel })
					.on("keydown", ({ key }) => (key === "Enter" || key === "F2" ? start : undefined), {
						preventDefault: true,
					})
			: editable
	return focusable.children(options.value)
}

/** The underline tabs of a group with two or more. */
const TabBar = (h: H, rename: Rename | null, section: Section, activeTabId: string, isEditable: boolean) =>
	HStack(h, { gap: "1", align: "center", shrink: true, className: "overflow-x-auto" })
		.attr("role", "tablist")
		.children(
			...Arr.map(section.tabs, (tab) => {
				const isActive = tab.id === activeTabId
				const pressable = Pressable(h, {
					className: "min-w-0 max-w-48 cursor-pointer font-medium outline-none",
				})
					.attrs({ role: "tab", "aria-selected": isActive ? "true" : "false" })
					.on("click", ViewMessage.ClickedSectionTab({ sectionId: section.id, tabId: tab.id }))
				const keyed = isEditable
					? pressable
							.attr("aria-keyshortcuts", "F2")
							.on(
								"keydown",
								({ key }) =>
									key === "F2"
										? ViewMessage.StartedRename({ sectionId: section.id, tabId: tab.id })
										: undefined,
								{ preventDefault: true },
							)
					: pressable
				return h.div
					.key(tab.id)
					.class(
						cn(
							"group/tab -mb-px flex shrink-0 items-center gap-1 border-b-2 px-2.5 py-2 text-xs",
							isActive
								? "border-primary text-foreground"
								: "border-transparent text-muted-foreground hover:text-foreground active:text-foreground",
						),
					)
					.children(
						keyed.children(
							InlineEditableText(h, rename, {
								sectionId: section.id,
								tabId: tab.id,
								value: tab.title,
								ariaLabel: `Rename tab ${tab.title}`,
								isEditable,
								isFocusable: false,
								className: "block truncate text-xs font-medium",
							}),
						),
						isEditable &&
							section.tabs.length > 1 &&
							IconButton(
								h,
								{
									size: "icon-xs",
									label: `Delete tab ${tab.title}`,
									className:
										"opacity-0 transition-opacity focus-visible:opacity-100 group-hover/tab:opacity-100 pointer-coarse:opacity-100",
								},
								[Icon(h, "TrashIcon")],
							).on(
								"click",
								ViewMessage.ClickedDeleteTab({ sectionId: section.id, tabId: tab.id }),
							),
					)
			}),
			isEditable &&
				IconButton(
					h,
					{ size: "icon-xs", label: "Add tab", variant: "ghost-muted", className: "shrink-0" },
					[Icon(h, "PlusIcon")],
				).on("click", ViewMessage.ClickedAddTab({ sectionId: section.id })),
		)

const optionEntries = (
	h: H,
	section: Section,
	index: number,
	sectionCount: number,
): ReadonlyArray<MenuEntry<ViewMessage>> => {
	const isCollapsible = section.collapsible !== false
	return [
		{ _tag: "Item", value: "add-tab", label: "Add tab", icon: "PlusIcon" },
		{ _tag: "Item", value: "move-up", label: "Move up", icon: "ArrowUpIcon", isDisabled: index === 0 },
		{
			_tag: "Item",
			value: "move-down",
			label: "Move down",
			isDisabled: index === Num.decrement(sectionCount),
			content: [Icon(h, "ArrowUpIcon", { className: "rotate-180" }), "Move down"],
		},
		{ _tag: "Separator" },
		...(isCollapsible
			? [
					{
						_tag: "Item",
						value: "collapsed-default",
						label: section.collapsed === true ? "Expanded by default" : "Collapsed by default",
					} as const,
				]
			: []),
		{ _tag: "Item", value: "collapsible", label: isCollapsible ? "Always expanded" : "Allow collapsing" },
		{ _tag: "Separator" },
		{ _tag: "Item", value: "delete", label: "Delete group", icon: "TrashIcon", variant: "destructive" },
	]
}

export type SectionViewInputs<R> = Readonly<{
	section: Section
	index: number
	sectionCount: number
	widgetCount: number
	activeTabId: string
	isCollapsed: boolean
	isEditable: boolean
	rename: Rename | null
	/** The active tab's grid, or `null` when it holds no widgets. */
	grid: View.Content<ViewMessage, R> | null
}>

const SectionBody = <R>(h: H, inputs: SectionViewInputs<R>) => {
	if (inputs.grid !== null) return h.div.class("pt-2").children(inputs.grid)
	const add = ViewMessage.ClickedAddSectionWidget({
		sectionId: inputs.section.id,
		tabId: inputs.activeTabId,
	})
	return inputs.isEditable
		? EmptyMessage(h, { className: "flex items-center gap-2 px-1 py-6 text-left" }).children(
				h.span.children("No widgets in this group yet"),
				Button(h, { variant: "ghost", size: "sm" }, [Icon(h, "PlusIcon"), "Add widget"]).on(
					"click",
					add,
				),
			)
		: EmptyMessage(h, { className: "px-1 py-6 text-left" }).children("This group is empty")
}

/** One collapsible widget group: a collapsed one renders its header only (nothing fetches). */
export const SectionView = <R>(h: H, inputs: SectionViewInputs<R>) => {
	const { section, isCollapsed, isEditable, activeTabId } = inputs
	const hasTabs = section.tabs.length >= 2
	const isCollapsible = section.collapsible !== false
	const showTabs = hasTabs && !isCollapsed
	const collapsedSummary = hasTabs
		? `${countLabel(section.tabs.length, "tab")} · ${countLabel(inputs.widgetCount, "widget")}`
		: countLabel(inputs.widgetCount, "widget")
	return h.section
		.key(section.id)
		.class("mt-5 first:mt-2 mb-3")
		.children(
			HStack(h, {
				gap: "2",
				align: "center",
				className: cn("border-b border-border", showTabs ? "pt-0.5 pb-0" : "py-2"),
			}).children(
				isCollapsible &&
					IconButton(
						h,
						{
							size: "icon-xs",
							label: isCollapsed ? `Expand ${section.title}` : `Collapse ${section.title}`,
							...(showTabs ? { className: "mb-1" } : undefined),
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
							ViewMessage.ClickedSectionChevron({
								sectionId: section.id,
								collapsed: !isCollapsed,
							}),
						),
				InlineEditableText(h, inputs.rename, {
					sectionId: section.id,
					tabId: null,
					value: section.title,
					ariaLabel: `Rename group ${section.title}`,
					isEditable,
					isFocusable: true,
					className: cn("min-w-0 truncate text-sm font-semibold", showTabs && "py-2"),
				}),
				isCollapsed &&
					Typography(h, {
						size: "2xs",
						tone: "muted",
						numeric: true,
						className: "shrink-0",
					}).children(collapsedSummary),
				showTabs &&
					h.div
						.class("ml-2 min-w-0 flex-1 self-end")
						.children(TabBar(h, inputs.rename, section, activeTabId, isEditable)),
				h.div
					.class(cn(hstackClass({ gap: "1" }), !showTabs && "ml-auto", showTabs && "mb-1"))
					.children(
						isEditable &&
							!isCollapsed &&
							IconButton(h, { size: "icon-xs", label: `Add widget to ${section.title}` }, [
								Icon(h, "PlusIcon"),
							]).on(
								"click",
								ViewMessage.ClickedAddSectionWidget({
									sectionId: section.id,
									tabId: activeTabId,
								}),
							),
						isEditable &&
							RowActionsMenu(h, {
								key: `section-menu-${section.id}`,
								id: `dashboard-section-menu-${section.id}`,
								entries: optionEntries(h, section, inputs.index, inputs.sectionCount),
								label: `${section.title} options`,
								onEmit: (event) =>
									event._tag === "SelectedItem"
										? ViewMessage.PickedSectionAction({
												sectionId: section.id,
												value: event.value,
											})
										: undefined,
							}),
					),
			),
			!isCollapsed && SectionBody(h, inputs),
		)
}

const trash = (h: H) => Icon(h, "TrashIcon", { className: "text-destructive" })

export type SectionDialogsInputs = Readonly<{
	document: DashboardDocument
	pendingSectionDelete: string | null
	isSectionDialogOpen: boolean
	pendingTabDelete: Readonly<{ sectionId: string; tabId: string }> | null
	isTabDialogOpen: boolean
}>

/** Keep the widgets somewhere sensible, or delete them too. */
export const SectionDialogs = (h: H, inputs: SectionDialogsInputs) => {
	const sections = inputs.document.sections ?? []
	const widgets = inputs.document.widgets
	const section = Arr.findFirst(sections, (candidate) => candidate.id === inputs.pendingSectionDelete)
	const sectionId = Option.getOrUndefined(Option.map(section, (found) => found.id))
	const sectionCount = Arr.filter(widgets, (widget) => widget.sectionId === sectionId).length
	const pendingTab = inputs.pendingTabDelete
	const tabs = Option.match(
		Arr.findFirst(sections, (candidate) => candidate.id === pendingTab?.sectionId),
		{ onNone: () => [], onSome: (found) => found.tabs },
	)
	const tab = Arr.findFirst(tabs, (candidate) => candidate.id === pendingTab?.tabId)
	const destination = Arr.findFirst(tabs, (candidate) => candidate.id !== pendingTab?.tabId)
	const titleOf = (found: Option.Option<{ readonly title?: string | null | undefined }>) =>
		Option.getOrElse(
			Option.flatMapNullishOr(found, (entry) => entry.title),
			() => "",
		)
	const tabCount = Arr.filter(
		widgets,
		(widget) => widget.sectionId === pendingTab?.sectionId && widget.tabId === pendingTab?.tabId,
	).length
	return [
		ConfirmDialog(h, {
			id: "dashboard-delete-section",
			open: inputs.isSectionDialogOpen,
			onClose: ViewMessage.ClosedSectionDialog(),
			icon: trash(h),
			title: `Delete “${titleOf(section)}”?`,
			description:
				sectionCount === 0
					? "This group is empty, so nothing else will be removed."
					: `This group holds ${countLabel(sectionCount, "widget")}. Keep them on the dashboard, or delete them with the group.`,
			secondaryAction:
				sectionCount > 0
					? {
							label: "Keep widgets",
							onClick: ViewMessage.ConfirmedDeleteSection({ action: "ungroup" }),
						}
					: undefined,
			confirmLabel: sectionCount === 0 ? "Delete group" : "Delete group & widgets",
			onConfirm: ViewMessage.ConfirmedDeleteSection({ action: "delete" }),
		}),
		ConfirmDialog(h, {
			id: "dashboard-delete-tab",
			open: inputs.isTabDialogOpen,
			onClose: ViewMessage.ClosedTabDialog(),
			icon: trash(h),
			title: `Delete tab “${titleOf(tab)}”?`,
			description:
				tabCount === 0
					? "This tab is empty, so nothing else will be removed."
					: `This tab holds ${countLabel(tabCount, "widget")}.`,
			secondaryAction:
				tabCount > 0
					? {
							label: `Move to “${titleOf(destination)}”`,
							onClick: ViewMessage.ConfirmedDeleteTab({ action: "move" }),
						}
					: undefined,
			confirmLabel: tabCount === 0 ? "Delete tab" : "Delete tab & widgets",
			onConfirm: ViewMessage.ConfirmedDeleteTab({ action: "delete" }),
		}),
	]
}
