/** Group steps: view state rides the URL with replace; every structural change is one write. */
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	localSectionView,
	type SectionViewSearch,
	withActiveTab,
	withSectionCollapsed,
} from "../kit/section-view-state"
import { SectionEdit } from "./lib/section-edit"
import { AppRoute, hrefOf } from "../../../route"
import { pickDashboardControlParams } from "../../../route/dashboard-controls"
import { Navigate } from "../../../app-requests"
import type { NativeToast } from "../../../outbox"
import { documentOf, type ViewDef, writeGateOf } from "./def"
import { EditBoardSections } from "./writes-more"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

/** The update applied to the picked controls, `mode` kept as the URL had it. */
const applySectionView = ($: $, update: (search: SectionViewSearch) => SectionViewSearch) => {
	// A previewed version's groups are browsed locally, never in the URL.
	if ($.model.previewedVersionId !== null)
		return $.evolve({ previewSectionView: localSectionView(update($.model.previewSectionView)) })
	const { collapsed, expanded, tab, widget, ...rest } = pickDashboardControlParams($.props.search)
	// The update may drop a key (an emptied list); only what it hands back is written.
	const controls = { ...rest, ...update({ collapsed, expanded, tab, widget }) }
	const search = $.props.search.mode === "edit" ? { ...controls, mode: "edit" as const } : controls
	return $.run(
		Navigate.make({
			url: hrefOf(
				AppRoute.Dashboard({
					dashboardId: AppRoute.Dashboard.fields.dashboardId.make($.props.dashboardId),
					search,
				}),
			),
			isReplace: true,
		}),
	)
}

/** The write for `edit`, or none while writes are off. */
const writeOf = ($: $, edit: SectionEdit, savedToast?: NativeToast) =>
	writeGateOf($.props, $.model, $.queries).isWriteBlocked
		? []
		: [
				EditBoardSections.make({
					orgId: $.props.context.orgId,
					dashboardId: $.props.dashboardId,
					edit,
					...Option.match(Option.fromUndefinedOr(savedToast), {
						onNone: () => undefined,
						onSome: (savedToast) => ({ savedToast }),
					}),
				}),
			]

const sectionsOf = ($: $) => documentOf($.model, $.queries)?.sections ?? []

/** The title of a section, or of one of its tabs. */
const titleOf = ($: $, sectionId: string, tabId: string | null): Option.Option<string> =>
	Option.flatMap(
		Arr.findFirst(sectionsOf($), (candidate) => candidate.id === sectionId),
		(section) =>
			tabId === null
				? Option.fromNullishOr(section.title)
				: Option.flatMapNullishOr(
						Arr.findFirst(section.tabs, (tab) => tab.id === tabId),
						(tab) => tab.title,
					),
	)

/** The group options menu: add tab, move up or down, the collapse defaults, delete. */
const sectionAction = ($: $, sectionId: string, value: string) => {
	const sections = sectionsOf($)
	const index = Option.getOrUndefined(Arr.findFirstIndex(sections, (section) => section.id === sectionId))
	const section = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(index), (index) => sections[index]),
	)
	if (index === undefined || section === undefined) return $.model
	switch (value) {
		case "add-tab":
			return $.run(...writeOf($, SectionEdit.AddTab({ sectionId })))
		case "move-up":
			return $.run(
				...writeOf(
					$,
					SectionEdit.ReorderSections({ fromIndex: index, toIndex: Num.decrement(index) }),
				),
			)
		case "move-down":
			return $.run(
				...writeOf(
					$,
					SectionEdit.ReorderSections({ fromIndex: index, toIndex: Num.increment(index) }),
				),
			)
		case "collapsed-default":
			return $.run(
				...writeOf(
					$,
					SectionEdit.SetCollapsedDefault({ sectionId, collapsed: !(section.collapsed ?? false) }),
				),
			)
		case "collapsible":
			return $.run(
				...writeOf(
					$,
					SectionEdit.SetCollapsible({ sectionId, collapsible: section.collapsible === false }),
				),
			)
		case "delete":
			return $.evolve({ pendingSectionDelete: sectionId, isSectionDialogOpen: true })
		default:
			return $.model
	}
}

const idsOf = (widgets: ReadonlyArray<{ readonly id: string }>) => Arr.map(widgets, (widget) => widget.id)

type Target = { readonly sectionId: string; readonly tabId: string }

export const sectionUpdate = {
	ClickedSectionChevron: (
		$: $,
		{ sectionId, collapsed }: { readonly sectionId: string; readonly collapsed: boolean },
	) => applySectionView($, (search) => withSectionCollapsed(search, sectionId, collapsed)),
	ClickedSectionTab: ($: $, { sectionId, tabId }: Target) =>
		applySectionView($, (search) => withActiveTab(search, sectionId, tabId)),
	ClickedAddSectionWidget: ($: $, { sectionId, tabId }: Target) =>
		$.evolve({ isPickerOpen: true, pickerTarget: { sectionId, tabId } }),
	PickedSectionAction: (
		$: $,
		{ sectionId, value }: { readonly sectionId: string; readonly value: string },
	) => sectionAction($, sectionId, value),
	StartedRename: (
		$: $,
		{ sectionId, tabId }: { readonly sectionId: string; readonly tabId: string | null },
	) =>
		!writeGateOf($.props, $.model, $.queries).isEditing
			? $.model
			: Option.match(titleOf($, sectionId, tabId), {
					onNone: () => $.model,
					onSome: (title) => $.evolve({ rename: { sectionId, tabId, draft: title } }),
				}),
	ChangedRenameDraft: ($: $, { value }: { readonly value: string }) =>
		$.model.rename === null ? $.model : $.evolve({ rename: { ...$.model.rename, draft: value } }),
	/** A trimmed, changed title is saved; an empty one is discarded. */
	SubmittedRename: ($: $) => {
		const rename = $.model.rename
		if (rename === null) return $.model
		const title = Str.trim(rename.draft)
		const isUnchanged =
			title === "" || Option.exists(titleOf($, rename.sectionId, rename.tabId), (v) => v === title)
		return $.evolve({ rename: null }).run(
			...(isUnchanged
				? []
				: writeOf(
						$,
						rename.tabId === null
							? SectionEdit.RenameSection({ sectionId: rename.sectionId, title })
							: SectionEdit.RenameTab({
									sectionId: rename.sectionId,
									tabId: rename.tabId,
									title,
								}),
					)),
		)
	},
	CancelledRename: ($: $) => $.evolve({ rename: null }),
	ClickedAddTab: ($: $, { sectionId }: { readonly sectionId: string }) =>
		$.run(...writeOf($, SectionEdit.AddTab({ sectionId }))),
	// The target alone: the message's own `_tag` would make `DeleteTab` refuse it on confirm.
	ClickedDeleteTab: ($: $, { sectionId, tabId }: Target) =>
		$.evolve({ pendingTabDelete: { sectionId, tabId }, isTabDialogOpen: true }),
	ClosedSectionDialog: ($: $) => $.evolve({ isSectionDialogOpen: false }),
	ClosedTabDialog: ($: $) => $.evolve({ isTabDialogOpen: false }),
	ConfirmedDeleteSection: ($: $, { action }: { readonly action: "ungroup" | "delete" }) => {
		const sectionId = $.model.pendingSectionDelete
		const closed = $.evolve({ isSectionDialogOpen: false })
		if (sectionId === null) return closed
		const document = documentOf($.model, $.queries)
		const held = Arr.filter(document?.widgets ?? [], (widget) => widget.sectionId === sectionId)
		const removed = action === "delete" ? held : []
		const sections = document?.sections ?? []
		const section = Option.map(
			Arr.findFirstWithIndex(sections, (group) => group.id === sectionId),
			([group, index]) => ({ section: { group, index } }),
		)
		const savedToast: NativeToast | undefined =
			removed.length === 0
				? undefined
				: {
						type: "default",
						title: `Group and ${removed.length === 1 ? "its widget" : `${removed.length} widgets`} deleted`,
						description: "",
						timeoutMs: 6000,
						rootAction: {
							label: "Undo",
							action: {
								_tag: "RestoreDashboardWidgets",
								orgId: $.props.context.orgId,
								dashboardId: $.props.dashboardId,
								widgets: removed,
								...Option.getOrUndefined(section),
							},
						},
					}
		return closed.run(
			...writeOf(
				$,
				SectionEdit.DeleteSection({ sectionId, action, widgetIds: idsOf(held) }),
				savedToast,
			),
		)
	},
	ConfirmedDeleteTab: ($: $, { action }: { readonly action: "move" | "delete" }) => {
		const pending = $.model.pendingTabDelete
		const closed = $.evolve({ isTabDialogOpen: false })
		if (pending === null) return closed
		const { sectionId, tabId } = pending
		const held = Arr.filter(
			documentOf($.model, $.queries)?.widgets ?? [],
			(widget) => widget.sectionId === sectionId && widget.tabId === tabId,
		)
		return closed.run(
			...writeOf($, SectionEdit.DeleteTab({ sectionId, tabId, action, widgetIds: idsOf(held) })),
		)
	},
}
