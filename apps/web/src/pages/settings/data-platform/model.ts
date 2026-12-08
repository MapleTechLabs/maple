// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Data platform tab's props, model and messages, and the reads its views share. */
import { UiSchema } from "effect/ui"
import type {
	OrgClickHouseApplySchemaStatus,
	OrgClickHouseCollectorConfigResponse,
	OrgClickHouseSettingsResponse,
} from "@maple/domain/http"
import { Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"

export const DataPlatformTabProps = Schema.Struct({
	orgId: Schema.String,
	nowMs: Schema.Number,
	timeZone: Schema.String,
})
export type DataPlatformTabProps = typeof DataPlatformTabProps.Type

export const ConnectionDraft = Schema.Struct({
	url: Schema.String,
	user: Schema.String,
	database: Schema.String,
	accessClientId: Schema.String,
})
export type ConnectionDraft = typeof ConnectionDraft.Type

export const ConnectionField = Schema.Literals(["url", "user", "database", "accessClientId"])
export type ConnectionField = typeof ConnectionField.Type

export const DataPlatformTabModel = Schema.Struct({
	/** The connection edits, `null` while the form shows the saved values. */
	draft: Schema.NullOr(ConnectionDraft),
	/** After a save, the saved values it started from: the edits stay until the refetch moves. */
	committedOver: Schema.NullOr(ConnectionDraft),
	password: Schema.String,
	accessClientSecret: Schema.String,
	isSaving: Schema.Boolean,
	isDisconnecting: Schema.Boolean,
	isDisconnectOpen: Schema.Boolean,
	isApplyOpen: Schema.Boolean,
	/** From the confirm until the status read reports the run (or the handoff wait ends). */
	isStarting: Schema.Boolean,
	/** A run was seen queued or running: its end toasts and reads the connection again. */
	isWatchingRun: Schema.Boolean,
	showUpToDate: Schema.Boolean,
	showFullCollectorConfig: Schema.Boolean,
	/** Drifted rows the user folded (they start open). */
	collapsedDrift: Schema.Array(Schema.String),
})
export type DataPlatformTabModel = typeof DataPlatformTabModel.Type

export const DATA_PLATFORM_TAB_ENTRY: DataPlatformTabModel = {
	draft: null,
	committedOver: null,
	password: "",
	accessClientSecret: "",
	isSaving: false,
	isDisconnecting: false,
	isDisconnectOpen: false,
	isApplyOpen: false,
	isStarting: false,
	isWatchingRun: false,
	showUpToDate: false,
	showFullCollectorConfig: false,
	collapsedDrift: [],
}

const failed = { error: Schema.String }

export const DataPlatformTabMessage = UiSchema.TaggedEnum({
	ChangedConnection: { field: ConnectionField, value: Schema.String },
	ChangedPassword: { value: Schema.String },
	ChangedAccessClientSecret: { value: Schema.String },
	ClickedSave: {},
	SavedConnection: {},
	FailedSave: failed,
	SettledCommit: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ClickedConfirmDisconnect: {},
	Disconnected: {},
	FailedDisconnect: failed,
	ClickedRefreshDiff: {},
	ToggledUpToDate: {},
	ToggledDrift: { name: Schema.String },
	ClickedReviewApply: {},
	ClosedApply: {},
	ClickedConfirmApply: {},
	StartedApply: { isAlreadyRunning: Schema.Boolean },
	FailedApply: failed,
	ElapsedStartingHandoff: {},
	TickedApplyPoll: {},
	SawRunActive: {},
	FinishedRun: { isFailed: Schema.Boolean, error: Schema.String },
	ClickedDownloadCollectorConfig: {},
	ToggledCollectorConfig: {},
})
export type DataPlatformTabMessage = typeof DataPlatformTabMessage.Type

export type DataPlatformQueries = Readonly<{
	settings: AsyncResult.AsyncResult<OrgClickHouseSettingsResponse, unknown>
	applyStatus: AsyncResult.AsyncResult<OrgClickHouseApplySchemaStatus, unknown>
	collectorConfig: AsyncResult.AsyncResult<OrgClickHouseCollectorConfigResponse, unknown>
}>

export const savedDraftOf = (settings: OrgClickHouseSettingsResponse): ConnectionDraft => ({
	url: settings.chUrl ?? "",
	user: settings.chUser ?? "default",
	database: settings.chDatabase ?? "default",
	accessClientId: settings.accessClientId ?? "",
})

export const sameDraft = (a: ConnectionDraft, b: ConnectionDraft) =>
	a.url === b.url && a.user === b.user && a.database === b.database && a.accessClientId === b.accessClientId

export const settingsOf = (queries: Pick<DataPlatformQueries, "settings">) =>
	Option.getOrNull(AsyncResult.value(queries.settings))

export const collectorConfigOf = (queries: Pick<DataPlatformQueries, "collectorConfig">) =>
	Option.getOrNull(AsyncResult.value(queries.collectorConfig))

/** The form: the edits, else the saved connection, else Maple's defaults. */
export const draftOf = (
	model: Pick<DataPlatformTabModel, "draft">,
	queries: Pick<DataPlatformQueries, "settings">,
): ConnectionDraft => {
	const settings = settingsOf(queries)
	return (
		model.draft ??
		(settings === null
			? { url: "", user: "default", database: "default", accessClientId: "" }
			: savedDraftOf(settings))
	)
}

export const statusOf = (queries: Pick<DataPlatformQueries, "applyStatus">) =>
	Option.getOrNull(AsyncResult.value(queries.applyStatus))

/** A run is queued or running. */
export const isRunActive = (queries: Pick<DataPlatformQueries, "applyStatus">): boolean => {
	const status = statusOf(queries)
	return status !== null && (status.status === "queued" || status.status === "running")
}

export const trimmed = (draft: ConnectionDraft): ConnectionDraft => ({
	url: Str.trim(draft.url),
	user: Str.trim(draft.user),
	database: Str.trim(draft.database),
	accessClientId: Str.trim(draft.accessClientId),
})
