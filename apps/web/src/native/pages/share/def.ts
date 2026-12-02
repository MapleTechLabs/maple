// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/share/$token`'s Schemas: the redacted board the token resolves to, each tile's answer, the
 * batches queued behind the one in flight, and the page's props, Model and messages.
 */
import { TimeRangeSchema } from "@maple/domain/http"
import {
	DashboardSectionSchema,
	SharedDataSource,
	SharedWidgetDisplayV3,
	WidgetLayoutSchema,
} from "@maple/widgets/dashboard"
import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { ShareSearch } from "../../../route/search"
import { nativePageProps } from "../../context"

/** A redacted widget, no stored query. */
export const ShareWidget = Schema.Struct({
	id: Schema.String,
	visualization: Schema.String,
	display: SharedWidgetDisplayV3,
	layout: WidgetLayoutSchema,
	sectionId: Schema.optionalKey(Schema.String),
	tabId: Schema.optionalKey(Schema.String),
	timeRange: Schema.optionalKey(TimeRangeSchema),
	dataSource: SharedDataSource,
})
export type ShareWidget = typeof ShareWidget.Type

export const SharedDashboard = Schema.Struct({
	mode: Schema.Literals(["public", "org"]),
	scope: Schema.Literals(["dashboard", "widget"]),
	embeddable: Schema.Boolean,
	dashboard: Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		timeRange: Schema.Unknown,
		widgets: Schema.Array(ShareWidget),
		/** Decoded on their own: a shape this build can't read costs the grouping only. */
		sections: Schema.Array(DashboardSectionSchema),
		refreshIntervalSeconds: Schema.optionalKey(Schema.Number),
	}),
})
export type SharedDashboard = typeof SharedDashboard.Type

export const ShareError = Schema.Union([
	Schema.TaggedStruct("NotFound", {}),
	Schema.TaggedStruct("SignInRequired", {}),
	Schema.TaggedStruct("WrongOrg", {}),
	/** Signed in to the owning org on a role that can't read telemetry; `message` is the server's denial. */
	Schema.TaggedStruct("Forbidden", { message: Schema.String }),
	Schema.TaggedStruct("RateLimited", {}),
	Schema.TaggedStruct("Unavailable", { message: Schema.String }),
])
export type ShareError = typeof ShareError.Type

/** What the token resolved to: the board, or why not. The query is `Initial` while it resolves. */
export const ShareResolve = Schema.Union([
	Schema.TaggedStruct("Ready", { share: SharedDashboard }),
	Schema.TaggedStruct("Failed", { error: ShareError }),
])
export type ShareResolve = typeof ShareResolve.Type

const ReadyData = Schema.Union([
	Schema.TaggedStruct("Rows", { rows: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
	Schema.TaggedStruct("Value", { value: Schema.Unknown }),
])

/** One tile's answer, from the batch it went out in. */
export const WidgetState = Schema.Union([
	Schema.TaggedStruct("Loading", {}),
	Schema.TaggedStruct("Ready", { data: ReadyData }),
	Schema.TaggedStruct("Error", {
		message: Schema.String,
		kind: Schema.NullOr(Schema.Literals(["range", "runtime"])),
	}),
])
export type WidgetState = typeof WidgetState.Type

export const BatchRequest = Schema.Struct({
	widgetId: Schema.String,
	key: Schema.String,
	maxDataPoints: Schema.optional(Schema.Number),
	transform: Schema.optional(Schema.Unknown),
})
export type BatchRequest = typeof BatchRequest.Type

export const QueuedBatch = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	variableValues: Schema.Record(Schema.String, Schema.String),
	requests: Schema.Array(BatchRequest),
})
export type QueuedBatch = typeof QueuedBatch.Type

export type ShareWindow = Readonly<{ startTime: string; endTime: string; label: string }>

export const ShareProps = nativePageProps({ token: Schema.String, search: ShareSearch })
export type ShareProps = typeof ShareProps.Type
export type ShareSearchValue = ShareProps["search"]

/**
 * What the viewer did and the batch protocol's bookkeeping. Tile answers live here, not in a query
 * per tile, because up to four tiles share one request and only the latest batch advances the queue.
 */
export const ShareModel = Schema.Struct({
	/** What read `nowMs`: only a Reload unsnaps the window and refetches tiles whose key held still. */
	clockRead: Schema.Literals(["Navigation", "AutoRefresh", "Reload"]),
	/** Each mounted tile's measured `maxDataPoints`. */
	options: Schema.Record(Schema.String, Schema.Number),
	/** The request key each widget was last fetched under. */
	requested: Schema.Record(Schema.String, Schema.String),
	/** The key each widget's last answer failed under; a tick retries it once, until the retry answers. */
	failedKeys: Schema.Record(Schema.String, Schema.String),
	isFlushScheduled: Schema.Boolean,
	/** Batches after the one in flight; each is awaited before the next is sent. */
	queuedBatches: Schema.Array(QueuedBatch),
	/** The id of the batch sent last; an older batch's answer settles its tiles but sends nothing. */
	sentBatchId: Schema.Number,
	states: Schema.Record(Schema.String, WidgetState),
	gridWidth: Schema.Number,
	/** `0` until the clock is read on entry. */
	nowMs: Schema.Number,
	/** Inside an iframe (a cross-origin parent counts), read once on entry. */
	isFramed: Schema.Boolean,
	/** The variables the last answered batch resolved. */
	variables: Schema.Record(Schema.String, Schema.String),
	/** Local section state: collapse overrides and active tabs. */
	sectionView: Schema.Struct({
		collapsed: Schema.optionalKey(Schema.String),
		expanded: Schema.optionalKey(Schema.String),
		tab: Schema.optionalKey(Schema.String),
	}),
})
export type ShareModel = typeof ShareModel.Type

export const ShareMessage = UiSchema.TaggedEnum({
	CompletedReadShareClock: { nowMs: Schema.Number },
	CompletedReadFrame: { isFramed: Schema.Boolean },
	/** The link's search moved (`?refresh=`, `?range=`), or was first read. */
	ChangedSearch: {},
	/** A tile measured itself: its `maxDataPoints`. */
	MeasuredTile: { widgetId: Schema.String, maxDataPoints: Schema.Number },
	MeasuredGrid: { width: Schema.Number },
	/** The frame the tiles reported in has passed: send what changed, in batches of four. */
	CompletedWaitFlushFrame: {},
	CompletedFetchBatch: {
		/** The `sentBatchId` the batch went out under; only the latest one advances the queue. */
		batchId: Schema.Number,
		/** The request key each widget in the batch was sent under; a newer key drops it. */
		keys: Schema.Record(Schema.String, Schema.String),
		states: Schema.Record(Schema.String, WidgetState),
		/** The variables the server resolved for this batch, when it sent them. */
		variables: Schema.optional(Schema.Record(Schema.String, Schema.String)),
	},
	ClickedSectionChevron: { sectionId: Schema.String, collapsed: Schema.Boolean },
	ClickedSectionTab: { sectionId: Schema.String, tabId: Schema.String },
	ClickedReload: {},
	TickedAutoRefresh: {},
	/** The clock a Reload or an auto-refresh tick resolves its relative window at. */
	CompletedReadReloadClock: { nowMs: Schema.Number },
	PickedRefreshInterval: { seconds: Schema.Number },
	ClickedSignIn: {},
})
export type ShareMessage = typeof ShareMessage.Type

export const entryModel: ShareModel = {
	clockRead: "Navigation",
	options: {},
	requested: {},
	failedKeys: {},
	isFlushScheduled: false,
	queuedBatches: [],
	sentBatchId: 0,
	states: {},
	gridWidth: 0,
	nowMs: 0,
	isFramed: false,
	variables: {},
	sectionView: {},
}
