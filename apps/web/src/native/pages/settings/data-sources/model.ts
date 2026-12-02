// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Data sources tab's props, Model, messages and events: the screen lives with the page, the rest here. */
import { UiSchema } from "@effect/ui"
import { DataSourceKind } from "@maple/domain/data-sources"
import type { V2DataSource, V2DataSourceCatalog } from "@maple/domain/http/v2"
import { V2CatalogEntry, V2DataSource as V2DataSourceSchema, V2SavedDataSource } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	Draft,
	DraftField,
	EntryDraft,
	Screen,
	TestOutcome,
} from "../../../../page/settings/data-sources/model"
import { emptyDraft } from "../../../../page/settings/data-sources/draft"

export { Draft, DraftField, EntryDraft, Screen }

export const DataSourcesTabProps = Schema.Struct({
	orgId: Schema.String,
	canManage: Schema.Boolean,
	nowMs: Schema.Number,
	timeZone: Schema.String,
	/** Which view shows: the list, the kind picker, the form or one source; the page holds it. */
	screen: Screen,
})
export type DataSourcesTabProps = typeof DataSourcesTabProps.Type

export const DataSourcesTabModel = Schema.Struct({
	draft: Draft,
	/** Field errors show once the form was submitted. */
	isSubmitted: Schema.Boolean,
	isSaving: Schema.Boolean,
	/** What the API said about the last save; a `param` places it under its field. */
	saveError: Schema.NullOr(LoadFailure),
	/** The last test result per source this visit. */
	tests: Schema.Array(TestOutcome),
	/** Sources with a connection test in flight; each source tests on its own. */
	testingIds: Schema.Array(Schema.String),
	/** What the connect or reconnect test warned about, shown on that source until a new test. */
	saveWarnings: Schema.NullOr(Schema.Struct({ id: Schema.String, warnings: Schema.Array(Schema.String) })),
	/** The source whose catalog refresh is in flight; cleared on leaving it. */
	refreshingId: Schema.NullOr(Schema.String),
	entryDraft: Schema.NullOr(EntryDraft),
	/** Why the editor's last save failed; the draft stays open to retry. */
	entryError: Schema.NullOr(LoadFailure),
	/** Curation writes in flight, keyed by source and entry (`savingKey`). */
	savingEntries: Schema.Array(Schema.String),
	isDeleteOpen: Schema.Boolean,
	isDeleting: Schema.Boolean,
})
export type DataSourcesTabModel = typeof DataSourcesTabModel.Type

export const DATA_SOURCES_TAB_ENTRY: DataSourcesTabModel = {
	draft: emptyDraft,
	isSubmitted: false,
	isSaving: false,
	saveError: null,
	tests: [],
	testingIds: [],
	saveWarnings: null,
	refreshingId: null,
	entryDraft: null,
	entryError: null,
	savingEntries: [],
	isDeleteOpen: false,
	isDeleting: false,
}

const failed = { error: LoadFailure }

export const DataSourcesTabMessage = UiSchema.TaggedEnum({
	ClickedConnect: {},
	ClickedKind: { kind: DataSourceKind },
	ClickedBack: {},
	ChangedField: { field: DraftField, value: Schema.String },
	ChangedEnvironment: { value: Schema.String },
	ToggledAgentAccess: {},
	ToggledAgentPii: {},
	ClickedSubmit: {},
	SavedSource: { saved: V2SavedDataSource, isCreate: Schema.Boolean },
	FailedSave: failed,
	ClickedOpen: { id: Schema.String },
	ClickedEdit: { id: Schema.String },
	ClickedTest: { id: Schema.String },
	TestedSource: { id: Schema.String, outcome: TestOutcome.fields.result },
	FailedTest: { id: Schema.String, error: LoadFailure },
	ClickedRefreshCatalog: {},
	RefreshedCatalog: { id: Schema.String, source: V2DataSourceSchema },
	FailedRefreshCatalog: { id: Schema.String, error: LoadFailure },
	ToggledEntryExposed: { name: Schema.String },
	ClickedEditEntry: { name: Schema.String },
	ChangedEntryNote: { value: Schema.String },
	ChangedEntryTimeField: { value: Schema.NullOr(Schema.String) },
	ChangedFieldNote: { field: Schema.String, value: Schema.String },
	ClickedSaveEntry: {},
	ClickedCancelEntry: {},
	UpdatedEntry: {
		id: Schema.String,
		name: Schema.String,
		fromEditor: Schema.Boolean,
		entry: V2CatalogEntry,
	},
	FailedUpdateEntry: {
		id: Schema.String,
		name: Schema.String,
		fromEditor: Schema.Boolean,
		error: LoadFailure,
	},
	ClickedDelete: {},
	ClosedDelete: {},
	ClickedConfirmDelete: {},
	DeletedSource: { id: Schema.String },
	FailedDelete: { id: Schema.String, error: LoadFailure },
})
export type DataSourcesTabMessage = typeof DataSourcesTabMessage.Type

/** The tab moved to another view: the page keeps it. */
export const DataSourcesTabEvents = UiSchema.TaggedEnum({ ChangedScreen: { screen: Screen } })

export type DataSourcesQueries = Readonly<{
	sources: AsyncResult.AsyncResult<ReadonlyArray<V2DataSource>, LoadFailure>
	catalog: AsyncResult.AsyncResult<V2DataSourceCatalog, LoadFailure>
}>

export type DsCtx = Readonly<{
	model: DataSourcesTabModel
	props: DataSourcesTabProps
	queries: DataSourcesQueries
}>

export const sourcesOf = (queries: Pick<DataSourcesQueries, "sources">): ReadonlyArray<V2DataSource> | null =>
	Option.getOrNull(AsyncResult.value(queries.sources))

export const sourceById = (
	queries: Pick<DataSourcesQueries, "sources">,
	id: string,
): Option.Option<V2DataSource> => Arr.findFirst(sourcesOf(queries) ?? [], (source) => source.id === id)

/** A curation write in flight, per source: `shop.payments` on prod and on staging are different entries. */
export const savingKey = (sourceId: string, entry: string): string => `${sourceId}\u0000${entry}`

/** Whether the open source has a write in flight for `entry`. */
export const isSavingEntry = (ctx: Pick<DsCtx, "model" | "props">, entry: string): boolean =>
	ctx.props.screen._tag === "Detail" &&
	Arr.contains(ctx.model.savingEntries, savingKey(ctx.props.screen.id, entry))

/** The open source's catalog, kept through a refetch. */
export const catalogOf = (queries: Pick<DataSourcesQueries, "catalog">): V2DataSourceCatalog | null =>
	Option.getOrNull(AsyncResult.value(queries.catalog))
