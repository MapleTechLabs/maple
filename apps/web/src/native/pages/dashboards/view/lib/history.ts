import { DashboardVersionChangeKind } from "@maple/domain/http"
import { Schema, String as Str } from "effect"

export const VersionRow = Schema.Struct({
	id: Schema.String,
	versionNumber: Schema.Number,
	changeKind: DashboardVersionChangeKind,
	changeSummary: Schema.NullOr(Schema.String),
	isRestore: Schema.Boolean,
	createdAt: Schema.String,
	createdBy: Schema.String,
})
export type VersionRow = typeof VersionRow.Type

export const KIND_LABEL = {
	created: "Created",
	renamed: "Renamed",
	description_changed: "Description",
	tags_changed: "Tags",
	time_range_changed: "Time range",
	variables_changed: "Variables",
	refresh_interval_changed: "Auto-refresh",
	widget_added: "Widget added",
	widget_removed: "Widget removed",
	widget_updated: "Widget updated",
	layout_changed: "Layout",
	section_added: "Group added",
	section_removed: "Group removed",
	section_updated: "Groups",
	restored: "Restored",
	multiple: "Edited",
} satisfies Record<DashboardVersionChangeKind, string>

/** The marker colour per change, from the chart and severity tokens. */
export const KIND_DOT = {
	created: "bg-primary",
	renamed: "bg-chart-1",
	description_changed: "bg-chart-1",
	tags_changed: "bg-chart-1",
	time_range_changed: "bg-chart-2",
	variables_changed: "bg-chart-2",
	refresh_interval_changed: "bg-chart-2",
	widget_added: "bg-chart-3",
	widget_removed: "bg-severity-warn",
	widget_updated: "bg-chart-4",
	layout_changed: "bg-muted-foreground",
	section_added: "bg-chart-3",
	section_removed: "bg-severity-warn",
	section_updated: "bg-muted-foreground",
	restored: "bg-primary ring-[3px] ring-primary-a3",
	multiple: "bg-chart-5",
} satisfies Record<DashboardVersionChangeKind, string>

export const actorInitials = (userId: string): string => {
	const upper = Str.toUpperCase(Str.trim(userId))
	if (upper === "") return "?"
	const chars = Str.replace(/[^A-Z0-9]/g, "")(upper)
	return Str.slice(0, 2)(chars) || Str.slice(0, 2)(upper)
}
