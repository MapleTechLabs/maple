import { saveFile } from "../../../../kit/save-file"
import { type DashboardDocument, PortableDashboardDocument } from "@maple/domain/http"
import { type V2DashboardCreateParams, v2WidgetsFromStored } from "@maple/domain/http/v2"
import { Effect, Schema, Array as Arr, String as Str, Option } from "effect"

// Stored widgets always carry a valid layout, so normalisation is a copy.

type Widget = DashboardDocument["widgets"][number]

export type PortableDashboard = Readonly<{
	name: string
	description?: string
	tags?: ReadonlyArray<string>
	timeRange: DashboardDocument["timeRange"]
	widgets: ReadonlyArray<Widget>
	sections?: DashboardDocument["sections"]
	variables?: DashboardDocument["variables"]
	refreshIntervalSeconds?: DashboardDocument["refreshIntervalSeconds"]
}>

/** What Export writes and Duplicate re-imports. */
export const toPortable = (document: DashboardDocument): PortableDashboard => ({
	name: document.name,
	...Option.match(Option.fromUndefinedOr(document.description), {
		onNone: () => undefined,
		onSome: (description) => ({ description }),
	}),
	...Option.match(Option.fromUndefinedOr(document.tags), {
		onNone: () => undefined,
		onSome: (tags) => ({ tags: [...tags] }),
	}),
	timeRange: document.timeRange,
	widgets: document.widgets,
	...Option.match(Option.fromUndefinedOr(document.sections), {
		onNone: () => undefined,
		onSome: (sections) => ({ sections }),
	}),
	...Option.match(Option.fromUndefinedOr(document.variables), {
		onNone: () => undefined,
		onSome: (variables) => ({ variables }),
	}),
	...Option.match(Option.fromUndefinedOr(document.refreshIntervalSeconds), {
		onNone: () => undefined,
		onSome: (refreshIntervalSeconds) => ({ refreshIntervalSeconds }),
	}),
})

/** The import's create body: name, description, tags, range, widgets, groups, variables, refresh interval. */
export const createPayload = (portable: PortableDashboard) =>
	Effect.map(v2WidgetsFromStored(portable.widgets), (widgets): V2DashboardCreateParams => ({
		name: portable.name,
		...Option.match(Option.fromUndefinedOr(portable.description), {
			onNone: () => undefined,
			onSome: (description) => ({ description }),
		}),
		...Option.match(Option.fromUndefinedOr(portable.tags), {
			onNone: () => undefined,
			onSome: (tags) => ({ tags }),
		}),
		timeRange: portable.timeRange,
		widgets,
		...Option.match(Option.fromUndefinedOr(portable.variables), {
			onNone: () => undefined,
			onSome: (variables) => ({ variables }),
		}),
		...Option.match(Option.fromUndefinedOr(portable.sections), {
			onNone: () => undefined,
			onSome: (sections) => ({ sections }),
		}),
		...Option.match(Option.fromUndefinedOr(portable.refreshIntervalSeconds), {
			onNone: () => undefined,
			onSome: (refreshIntervalSeconds) => ({ refreshIntervalSeconds }),
		}),
	}))

/** The import file is not a portable dashboard. */
export class PortableDashboardParseError extends Schema.TaggedError<PortableDashboardParseError>()(
	"@maple/web/dashboards/PortableDashboardParseError",
	{ message: Schema.String },
) {}

const decodePortable = Schema.decodeUnknownEffect(PortableDashboardDocument)

/** A route arm's params lose any baked absolute window. */
const stripWidgetTimeParams = (widget: Widget): Widget => {
	const dataSource = widget.dataSource
	if (dataSource.kind !== "route") return widget
	const params = dataSource.params
	if (params === undefined || !("startTime" in params || "endTime" in params)) return widget
	const { startTime: _startTime, endTime: _endTime, ...rest } = params
	return { ...widget, dataSource: { ...dataSource, params: rest } }
}

/** Parses an already-parsed JSON value. */
export const parsePortable = (parsed: unknown) =>
	Effect.mapBoth(decodePortable(parsed), {
		onFailure: (error) => new PortableDashboardParseError({ message: error.message }),
		onSuccess: (decoded): PortableDashboard => ({
			name: decoded.name,
			...Option.match(Option.fromUndefinedOr(decoded.description), {
				onNone: () => undefined,
				onSome: (description) => ({ description }),
			}),
			...Option.match(Option.fromUndefinedOr(decoded.tags), {
				onNone: () => undefined,
				onSome: (tags) => ({ tags: [...tags] }),
			}),
			...Option.match(Option.fromUndefinedOr(decoded.variables), {
				onNone: () => undefined,
				onSome: (variables) => ({ variables }),
			}),
			...Option.match(Option.fromUndefinedOr(decoded.sections), {
				onNone: () => undefined,
				onSome: (sections) => ({ sections }),
			}),
			...Option.match(Option.fromUndefinedOr(decoded.refreshIntervalSeconds), {
				onNone: () => undefined,
				onSome: (refreshIntervalSeconds) => ({ refreshIntervalSeconds }),
			}),
			timeRange: decoded.timeRange,
			widgets: Arr.map(decoded.widgets, stripWidgetTimeParams),
		}),
	})

export const isPersesDashboardJson = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" &&
	value !== null &&
	!Arr.isArray(value) &&
	"kind" in value &&
	value.kind === "Dashboard" &&
	"spec" in value &&
	typeof value.spec === "object" &&
	value.spec !== null

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const hasGrafanaPanels = (value: Record<string, unknown>) =>
	Arr.isArray(value.panels) || Arr.isArray(value.rows)

/**
 * A Grafana dashboard: `panels` or the old `rows` with a `schemaVersion`, or the API's
 * `{ dashboard, meta }` envelope around one. Maple JSON has `widgets`, Perses `kind`.
 */
export const isGrafanaDashboardJson = (value: unknown): value is Record<string, unknown> => {
	if (!isPlainObject(value)) return false
	if (isPlainObject(value.dashboard)) return hasGrafanaPanels(value.dashboard)
	return hasGrafanaPanels(value) && value.schemaVersion !== undefined
}

const sanitizeFilenameSegment = (value: string): string => {
	const sanitized = Str.trim(Str.replace(/[^a-zA-Z0-9-_ ]/g, "")(value))
	return sanitized.length > 0 ? sanitized : "dashboard"
}

const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

/** The JSON file through a temporary anchor. */
export const downloadPortable = (document: DashboardDocument) =>
	Effect.flatMap(encodePrettyJson(toPortable(document)), (json) =>
		saveFile(`${sanitizeFilenameSegment(document.name)}.json`, json, "application/json"),
	)
