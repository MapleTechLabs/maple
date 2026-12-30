import type { DashboardDocument } from "@maple/domain/http"
import { Array as Arr, Schema } from "effect"
import { defineTaggedUnion } from "@maple/views/data/tagged-union"
import {
	withAddedSection,
	withAddedTab,
	withMovedWidget,
	withoutSection,
	withoutTab,
	withRenamedSection,
	withRenamedTab,
	withReorderedSections,
	withSectionCollapsedDefault,
	withSectionCollapsible,
} from "../../kit/sections"
import { DashboardConflictError, type DocumentFields } from "../../model/kit/store"

// A section or tab write as data: a Command carries one and applies it to the current document,
// minting the new ids itself.

const Target = Schema.NullOr(Schema.Struct({ sectionId: Schema.String, tabId: Schema.String }))

export const SectionEdit = defineTaggedUnion({
	AddSection: {},
	RenameSection: { sectionId: Schema.String, title: Schema.String },
	SetCollapsedDefault: { sectionId: Schema.String, collapsed: Schema.Boolean },
	SetCollapsible: { sectionId: Schema.String, collapsible: Schema.Boolean },
	ReorderSections: { fromIndex: Schema.Number, toIndex: Schema.Number },
	/** `widgetIds`: what the group held when its delete was confirmed; nothing else goes with it. */
	DeleteSection: {
		sectionId: Schema.String,
		action: Schema.Literals(["ungroup", "delete"]),
		widgetIds: Schema.Array(Schema.String),
	},
	AddTab: { sectionId: Schema.String },
	RenameTab: { sectionId: Schema.String, tabId: Schema.String, title: Schema.String },
	DeleteTab: {
		sectionId: Schema.String,
		tabId: Schema.String,
		action: Schema.Literals(["move", "delete"]),
		widgetIds: Schema.Array(Schema.String),
	},
	MoveWidget: { widgetId: Schema.String, target: Target },
})
export type SectionEdit = typeof SectionEdit.Type

type Widget = DashboardDocument["widgets"][number]

/** The refusal when a delete would take a widget that was not there when it was confirmed. */
const refusal = (
	document: DashboardDocument,
	noun: "group" | "tab",
	widgetIds: ReadonlyArray<string>,
	isDoomed: (widget: Widget) => boolean,
): DashboardConflictError | undefined =>
	Arr.some(document.widgets, (widget) => isDoomed(widget) && !Arr.contains(widgetIds, widget.id))
		? new DashboardConflictError({
				message: `Someone else added a widget to this ${noun} before it was deleted. Nothing was deleted; check the ${noun} and try again.`,
				rawId: document.id,
			})
		: undefined

/** Applies an edit; `nextId` mints the ids a new group or tab needs, in a fixed call order. */
export const applySectionEdit = (
	edit: SectionEdit,
	document: DashboardDocument,
	nowIso: DashboardDocument["updatedAt"],
	nextId: () => string,
): DocumentFields | DashboardConflictError =>
	SectionEdit.match(edit, {
		AddSection: () => withAddedSection(document, { sectionId: nextId(), tabId: nextId() }, nowIso),
		RenameSection: ({ sectionId, title }) => withRenamedSection(document, sectionId, title, nowIso),
		SetCollapsedDefault: ({ sectionId, collapsed }) =>
			withSectionCollapsedDefault(document, sectionId, collapsed, nowIso),
		SetCollapsible: ({ sectionId, collapsible }) =>
			withSectionCollapsible(document, sectionId, collapsible, nowIso),
		ReorderSections: ({ fromIndex, toIndex }) =>
			withReorderedSections(document, fromIndex, toIndex, nowIso),
		DeleteSection: ({ sectionId, action, widgetIds }) =>
			(action === "delete"
				? refusal(document, "group", widgetIds, (widget) => widget.sectionId === sectionId)
				: undefined) ?? withoutSection(document, sectionId, action, nowIso),
		AddTab: ({ sectionId }) => withAddedTab(document, sectionId, nextId(), nowIso),
		RenameTab: ({ sectionId, tabId, title }) => withRenamedTab(document, sectionId, tabId, title, nowIso),
		DeleteTab: ({ sectionId, tabId, action, widgetIds }) =>
			(action === "delete"
				? refusal(
						document,
						"tab",
						widgetIds,
						(widget) => widget.sectionId === sectionId && widget.tabId === tabId,
					)
				: undefined) ?? withoutTab(document, sectionId, tabId, action, nowIso),
		MoveWidget: ({ widgetId, target }) => withMovedWidget(document, widgetId, target, nowIso),
	})
