/** Settings -> Data sources: databases and APIs Maple queries in place. */
import { Command } from "effect/ui"
import { Html } from "effect/ui/html"
import { type DataSourceKind, ExternalDataSourceId } from "@maple/domain/data-sources"
import {
	type V2CatalogEntry,
	V2CatalogEntryUpdateParams,
	V2DataSource,
	V2DataSourceCatalog,
	V2DataSourceCreateParams,
	V2DataSourceUpdateParams,
} from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Record as Rec, Schema, String as Str } from "effect"
import { createParamsOf, draftOf, emptyDraft, isDraftValid, updateParamsOf } from "./draft"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import {
	DataSourceCatalogTag,
	DataSourcesTag,
	ListDataSources,
	ReadDataSourceCatalog,
} from "../../../queries/settings-data-sources"
import {
	catalogOf,
	DATA_SOURCES_TAB_ENTRY,
	DataSourcesTabEvents,
	DataSourcesTabMessage as Msg,
	DataSourcesTabMessage,
	DataSourcesTabModel,
	DataSourcesTabProps,
	isSavingEntry,
	type Screen,
	savingKey,
	sourceById,
	sourcesOf,
} from "./model"
import { dataSourcesTabView } from "./view"

const decodeSourceId = Schema.decodeUnknownOption(ExternalDataSourceId)

/** The list with `saved` in place of its old self, or added. */
const upsert = (sources: ReadonlyArray<V2DataSource>, saved: V2DataSource) =>
	Arr.some(sources, (source) => source.id === saved.id)
		? Arr.map(sources, (source) => (source.id === saved.id ? saved : source))
		: Arr.append(sources, saved)

const putEntry = (catalog: V2DataSourceCatalog, entry: V2CatalogEntry): V2DataSourceCatalog => ({
	...catalog,
	entries: Arr.map(catalog.entries, (current) => (current.name === entry.name ? entry : current)),
})

const writeList = (orgId: string, sources: ReadonlyArray<V2DataSource>) => [
	ListDataSources.set({ orgId }, sources),
]

const savedWrites = (
	success: DataSourcesTabMessage,
	{ orgId, current }: { readonly orgId: string; readonly current: ReadonlyArray<V2DataSource> },
) => {
	if (success._tag !== "SavedSource") return []
	const { warnings: _warnings, ...saved } = success.saved
	return writeList(orgId, upsert(current, saved))
}

export class CreateDataSource extends Command.Service<CreateDataSource>()("dataSources/Create", {
	/** `current`: the list as the form saw it; the new source lands in it, as the answer says. */
	args: { orgId: Schema.String, payload: V2DataSourceCreateParams, current: Schema.Array(V2DataSource) },
	success: Msg,
	writes: savedWrites,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ payload }) =>
					client.dataSources.create({ payload }).pipe(
						Effect.match({
							onSuccess: (saved) => Msg.SavedSource({ saved, isCreate: true }),
							onFailure: (error) => Msg.FailedSave({ error: toLoadFailure(error) }),
						}),
					),
		),
	)
}

export class UpdateDataSource extends Command.Service<UpdateDataSource>()("dataSources/Update", {
	args: {
		orgId: Schema.String,
		id: ExternalDataSourceId,
		payload: V2DataSourceUpdateParams,
		current: Schema.Array(V2DataSource),
	},
	success: Msg,
	writes: savedWrites,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, payload }) =>
					client.dataSources.update({ params: { id }, payload }).pipe(
						Effect.match({
							onSuccess: (saved) => Msg.SavedSource({ saved, isCreate: false }),
							onFailure: (error) => Msg.FailedSave({ error: toLoadFailure(error) }),
						}),
					),
		),
	)
}

export class TestDataSource extends Command.Service<TestDataSource>()("dataSources/Test", {
	args: { id: ExternalDataSourceId, key: Schema.String },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, key }) =>
					client.dataSources.test({ params: { id } }).pipe(
						Effect.match({
							onSuccess: (outcome) => Msg.TestedSource({ id: key, outcome }),
							onFailure: (error) => Msg.FailedTest({ id: key, error: toLoadFailure(error) }),
						}),
					),
		),
	)
}

export class RefreshDataSourceCatalog extends Command.Service<RefreshDataSourceCatalog>()(
	"dataSources/RefreshCatalog",
	{
		args: { orgId: Schema.String, id: ExternalDataSourceId, current: Schema.Array(V2DataSource) },
		success: Msg,
		writes: (success, { orgId, current }) =>
			success._tag === "RefreshedCatalog" ? writeList(orgId, upsert(current, success.source)) : [],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.dataSources.refreshCatalog({ params: { id } }).pipe(
						Effect.match({
							onSuccess: (source) => Msg.RefreshedCatalog({ id, source }),
							onFailure: (error) =>
								Msg.FailedRefreshCatalog({ id, error: toLoadFailure(error) }),
						}),
					),
		),
	)
}

export class UpdateCatalogEntry extends Command.Service<UpdateCatalogEntry>()("dataSources/UpdateEntry", {
	/** `fromEditor`: the open editor's save, which closes it only once the write succeeds. */
	args: {
		orgId: Schema.String,
		id: ExternalDataSourceId,
		entry: Schema.String,
		payload: V2CatalogEntryUpdateParams,
		fromEditor: Schema.Boolean,
		catalog: V2DataSourceCatalog,
	},
	success: Msg,
	writes: (success, { orgId, id, catalog }) =>
		success._tag === "UpdatedEntry"
			? [ReadDataSourceCatalog.set({ orgId, id }, putEntry(catalog, success.entry))]
			: [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, entry, payload, fromEditor }) =>
					client.dataSources.updateCatalogEntry({ params: { id, entry }, payload }).pipe(
						Effect.match({
							onSuccess: (updated) =>
								Msg.UpdatedEntry({ id, name: entry, fromEditor, entry: updated }),
							onFailure: (error) =>
								Msg.FailedUpdateEntry({
									id,
									name: entry,
									fromEditor,
									error: toLoadFailure(error),
								}),
						}),
					),
		),
	)
}

export class DeleteDataSource extends Command.Service<DeleteDataSource>()("dataSources/Delete", {
	args: { orgId: Schema.String, id: ExternalDataSourceId, current: Schema.Array(V2DataSource) },
	success: Msg,
	writes: (success, { orgId, current }) =>
		success._tag === "DeletedSource"
			? writeList(
					orgId,
					Arr.filter(current, (source) => source.id !== success.id),
				)
			: [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.dataSources.delete({ params: { id } }).pipe(
						Effect.match({
							onSuccess: () => Msg.DeletedSource({ id }),
							onFailure: (error) => Msg.FailedDelete({ id, error: toLoadFailure(error) }),
						}),
					),
		),
	)
}

/** A test or a refresh recorded its outcome on the source; the list or the catalog reads it again. */
export class RefreshDataSources extends Command.Service<RefreshDataSources>()("dataSources/Refresh", {
	args: { read: Schema.Literals(["list", "catalog"]) },
	invalidates: ({ read }) => [read === "list" ? DataSourcesTag : DataSourceCatalogTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Where `/integrations` sends the tab: one source's page, or a kind's connect form. */
export const screenOf = (
	target: Readonly<{ source?: string | undefined; connect?: DataSourceKind | undefined }>,
): Screen =>
	Option.match(target.source === undefined ? Option.none() : decodeSourceId(target.source), {
		onSome: (id) => ({ _tag: "Detail", id }),
		onNone: () =>
			target.connect !== undefined
				? { _tag: "Form", kind: target.connect, editing: null }
				: { _tag: "List" },
	})

export const DataSourcesTabDef = Html.component({
	name: "DataSourcesTab",
	props: DataSourcesTabProps,
	model: DataSourcesTabModel,
	message: DataSourcesTabMessage,
	events: DataSourcesTabEvents,
	queries: {
		sources: { query: ListDataSources, args: ({ props }) => ({ orgId: props.orgId }) },
		catalog: {
			query: ReadDataSourceCatalog,
			args: ({ props }) =>
				props.screen._tag === "Detail"
					? Option.getOrUndefined(
							Option.map(decodeSourceId(props.screen.id), (id) => ({ orgId: props.orgId, id })),
						)
					: undefined,
		},
	},
})

type Impl = Parameters<typeof DataSourcesTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedSubmit: unknown }>
type Step = Parameters<Update["ClickedSubmit"]>[0]

const resetForm = { isSubmitted: false, isSaving: false, saveError: null } as const

const toast = (type: "default" | "success" | "error" | "info", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const goTo = (screen: Screen) => DataSourcesTabEvents.ChangedScreen({ screen })

const detailSource = ($: Step) =>
	$.props.screen._tag === "Detail" ? sourceById($.queries, $.props.screen.id) : Option.none()

const isOpenDetail = ($: Step, id: string) => $.props.screen._tag === "Detail" && $.props.screen.id === id

const entryNamed = ($: Step, name: string): Option.Option<V2CatalogEntry> =>
	Option.flatMap(Option.fromNullishOr(catalogOf($.queries)), (catalog) =>
		Arr.findFirst(catalog.entries, (entry) => entry.name === name),
	)

const openDetail = ($: Step, id: string, model: Partial<DataSourcesTabModel> = {}) =>
	$.evolve({ ...model, entryDraft: null, entryError: null }).emit(goTo({ _tag: "Detail", id }))

/** The picker's choice for what the API returned: detected (`null`), none (`""`) or a field. */
const timeFieldChoice = (entry: V2CatalogEntry): string | null => {
	if (entry.time_field === entry.detected_time_field) return null
	return entry.time_field ?? ""
}

/** The note when it changed; an emptied one is `""`, which hides the source's note too. */
const notePatch = (entry: Option.Option<V2CatalogEntry>, draftNote: string) => {
	const note = Str.trim(draftNote)
	const current = Option.match(entry, { onNone: () => null, onSome: (found) => found.note ?? "" })
	return note === current ? {} : { note }
}

const curate = (
	$: Step,
	name: string,
	payload: V2CatalogEntryUpdateParams,
	fromEditor = false,
	extra: Partial<DataSourcesTabModel> = {},
) =>
	Option.match(
		Option.all({ source: detailSource($), catalog: Option.fromNullishOr(catalogOf($.queries)) }),
		{
			onNone: () => $.model,
			onSome: ({ source, catalog }) =>
				$.evolve({
					...extra,
					savingEntries: Arr.append($.model.savingEntries, savingKey(source.id, name)),
				}).run(
					UpdateCatalogEntry.make({
						orgId: $.props.orgId,
						id: source.id,
						entry: name,
						payload,
						fromEditor,
						catalog,
					}),
				),
		},
	)

const editEntry = (
	$: Step,
	edit: (draft: NonNullable<DataSourcesTabModel["entryDraft"]>) => DataSourcesTabModel["entryDraft"],
) => ($.model.entryDraft === null ? $.model : $.evolve({ entryDraft: edit($.model.entryDraft) }))

const submit = ($: Step) => {
	const screen = $.props.screen
	if (screen._tag !== "Form" || $.model.isSaving) return $.model
	const { kind, editing } = screen
	const submitted = { isSubmitted: true, saveError: null }
	if (!isDraftValid($.model.draft, kind, editing !== null)) return $.evolve(submitted)
	const current = sourcesOf($.queries) ?? []
	const edited = editing === null ? Option.none() : sourceById($.queries, editing)
	return $.evolve({ ...submitted, isSaving: true }).run(
		Option.match(edited, {
			onNone: () =>
				CreateDataSource.make({
					orgId: $.props.orgId,
					payload: createParamsOf($.model.draft, kind),
					current,
				}),
			onSome: (source) =>
				UpdateDataSource.make({
					orgId: $.props.orgId,
					id: source.id,
					payload: updateParamsOf($.model.draft, kind, source),
					current,
				}),
		}),
	)
}

const update: Update = {
	ClickedConnect: ($) => $.emit(goTo({ _tag: "PickKind" })),
	ClickedKind: ($, { kind }) =>
		$.evolve({ ...resetForm, draft: emptyDraft }).emit(goTo({ _tag: "Form", kind, editing: null })),
	ClickedBack: ($) =>
		$.evolve({ ...resetForm, entryDraft: null, entryError: null, refreshingId: null }).emit(
			goTo({ _tag: "List" }),
		),
	ChangedField: ($, { field, value }) => $.evolve({ draft: { ...$.model.draft, [field]: value } }),
	ChangedEnvironment: ($, { value }) =>
		value === "production" || value === "staging" || value === "development" || value === "other"
			? $.evolve({ draft: { ...$.model.draft, environment: value } })
			: $.model,
	ToggledAgentAccess: ($) =>
		$.evolve({ draft: { ...$.model.draft, agentAccess: !$.model.draft.agentAccess } }),
	ToggledAgentPii: ($) => $.evolve({ draft: { ...$.model.draft, agentPii: !$.model.draft.agentPii } }),
	ClickedSubmit: ($) => submit($),
	SavedSource: ($, { saved, isCreate }) => {
		const { warnings } = saved
		return openDetail($, saved.id, {
			...resetForm,
			saveWarnings: warnings.length === 0 ? null : { id: saved.id, warnings },
			// The connection just passed a fresh test; an older result would hide its warnings.
			tests: Arr.filter($.model.tests, (test) => test.id !== saved.id),
		}).run(toast("success", isCreate ? `Connected ${saved.name}` : `Saved ${saved.name}`))
	},
	FailedSave: ($, { error }) => $.evolve({ isSaving: false, saveError: error }),
	ClickedOpen: ($, { id }) => (Option.isNone(sourceById($.queries, id)) ? $.model : openDetail($, id)),
	ClickedEdit: ($, { id }) =>
		Option.match(sourceById($.queries, id), {
			onNone: () => $.model,
			onSome: (source) =>
				$.evolve({ ...resetForm, draft: draftOf(source) }).emit(
					goTo({ _tag: "Form", kind: source.kind, editing: source.id }),
				),
		}),
	ClickedTest: ($, { id }) =>
		Arr.contains($.model.testingIds, id)
			? $.model
			: Option.match(sourceById($.queries, id), {
					onNone: () => $.model,
					onSome: (source) =>
						$.evolve({ testingIds: [...$.model.testingIds, id] }).run(
							TestDataSource.make({ id: source.id, key: id }),
						),
				}),
	// The test recorded its outcome on the source; the list reads the new status.
	TestedSource: ($, { id, outcome }) =>
		$.evolve({
			testingIds: Arr.filter($.model.testingIds, (testing) => testing !== id),
			saveWarnings: $.model.saveWarnings?.id === id ? null : $.model.saveWarnings,
			tests: [...Arr.filter($.model.tests, (test) => test.id !== id), { id, result: outcome }],
		}).run(RefreshDataSources.make({ read: "list" })),
	FailedTest: ($, { id, error }) =>
		$.evolve({ testingIds: Arr.filter($.model.testingIds, (testing) => testing !== id) }).run(
			toast("error", "Could not run the test", error.message),
		),
	ClickedRefreshCatalog: ($) =>
		$.model.refreshingId !== null
			? $.model
			: Option.match(detailSource($), {
					onNone: () => $.model,
					onSome: (source) =>
						$.evolve({ refreshingId: source.id }).run(
							RefreshDataSourceCatalog.make({
								orgId: $.props.orgId,
								id: source.id,
								current: sourcesOf($.queries) ?? [],
							}),
						),
				}),
	ClickedRetrySources: ($) => $.run(RefreshDataSources.make({ read: "list" })),
	ClickedRetryCatalog: ($) => $.run(RefreshDataSources.make({ read: "catalog" })),
	RefreshedCatalog: ($, { id }) => {
		const pending = $.model.refreshingId === id ? null : $.model.refreshingId
		// A refresh for a source the admin left only clears its pending state.
		return !isOpenDetail($, id)
			? $.evolve({ refreshingId: pending })
			: $.evolve({ refreshingId: pending }).run(
					RefreshDataSources.make({ read: "catalog" }),
					toast("success", "Catalog refreshed"),
				)
	},
	// The source keeps the refresh's error; the list shows it from the next read.
	FailedRefreshCatalog: ($, { id, error }) =>
		$.evolve({ refreshingId: $.model.refreshingId === id ? null : $.model.refreshingId }).run(
			RefreshDataSources.make({ read: "list" }),
			toast("error", "Could not refresh the catalog", error.message),
		),
	ToggledEntryExposed: ($, { name }) =>
		Option.match(entryNamed($, name), {
			onNone: () => $.model,
			onSome: (entry) => curate($, entry.name, { exposed: !entry.exposed }),
		}),
	ClickedEditEntry: ($, { name }) =>
		// Another entry's open draft keeps its unsaved notes until it is saved or closed.
		$.model.entryDraft !== null && $.model.entryDraft.name !== name
			? $.model
			: Option.match(entryNamed($, name), {
					onNone: () => $.model,
					onSome: (entry) =>
						$.evolve({
							entryError: null,
							entryDraft: {
								name: entry.name,
								note: entry.note ?? "",
								timeField: timeFieldChoice(entry),
								fieldNotes: Rec.fromEntries(
									Arr.flatMap(
										entry.fields,
										(field): ReadonlyArray<readonly [string, string]> =>
											field.note === null ? [] : [[field.name, field.note]],
									),
								),
							},
						}),
				}),
	ChangedEntryNote: ($, { value }) => editEntry($, (draft) => ({ ...draft, note: value })),
	ChangedEntryTimeField: ($, { value }) => editEntry($, (draft) => ({ ...draft, timeField: value })),
	ChangedFieldNote: ($, { field, value }) =>
		editEntry($, (draft) => ({ ...draft, fieldNotes: { ...draft.fieldNotes, [field]: value } })),
	ClickedCancelEntry: ($) => $.evolve({ entryDraft: null, entryError: null }),
	ClickedSaveEntry: ($) => {
		const draft = $.model.entryDraft
		if (draft === null || isSavingEntry({ model: $.model, props: $.props }, draft.name)) return $.model
		// The draft stays until the write lands, so a failure keeps the edits.
		return curate(
			$,
			draft.name,
			{
				...notePatch(entryNamed($, draft.name), draft.note),
				time_field: draft.timeField,
				// An emptied note is sent as "", which hides the source's own comment.
				field_notes: Rec.map(draft.fieldNotes, Str.trim),
			},
			true,
			{ entryError: null },
		)
	},
	UpdatedEntry: ($, { id, name, fromEditor }) => {
		const key = savingKey(id, name)
		const savingEntries = Arr.filter($.model.savingEntries, (saving) => saving !== key)
		const isEditorSave = isOpenDetail($, id) && fromEditor && $.model.entryDraft?.name === name
		const saved = $.evolve(
			isEditorSave ? { savingEntries, entryDraft: null, entryError: null } : { savingEntries },
		)
		// Each save writes the catalog as it was at its click, so of several at once the last to land undoes the others.
		return savingEntries.length === 0 ? saved.run(RefreshDataSources.make({ read: "catalog" })) : saved
	},
	FailedUpdateEntry: ($, { id, name, fromEditor, error }) => {
		const key = savingKey(id, name)
		const savingEntries = Arr.filter($.model.savingEntries, (saving) => saving !== key)
		const isEditorSave = isOpenDetail($, id) && fromEditor && $.model.entryDraft?.name === name
		const failed = isEditorSave
			? $.evolve({ savingEntries, entryError: error })
			: $.evolve({ savingEntries }).run(toast("error", `Could not update ${name}`, error.message))
		// A save that landed while this one ran left the read to it.
		return savingEntries.length === 0 ? failed.run(RefreshDataSources.make({ read: "catalog" })) : failed
	},
	ClickedDelete: ($) => $.evolve({ isDeleteOpen: true }),
	ClosedDelete: ($) => ($.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false })),
	ClickedConfirmDelete: ($) =>
		$.model.isDeleting
			? $.model
			: Option.match(detailSource($), {
					onNone: () => $.model,
					onSome: (source) =>
						$.evolve({ isDeleting: true }).run(
							DeleteDataSource.make({
								orgId: $.props.orgId,
								id: source.id,
								current: sourcesOf($.queries) ?? [],
							}),
						),
				}),
	DeletedSource: ($, { id }) => {
		// The deleted source, by the answer's id: the admin may have opened another meanwhile.
		const closed = $.evolve({ isDeleting: false, isDeleteOpen: false }).run(
			RefreshDataSources.make({ read: "list" }),
			toast("success", "Data source deleted"),
		)
		return isOpenDetail($, id) ? closed.emit(goTo({ _tag: "List" })) : closed
	},
	FailedDelete: ($, { error }) =>
		$.evolve({ isDeleting: false, isDeleteOpen: false }).run(
			toast("error", "Could not delete the data source", error.message),
		),
}

const view: Impl["view"] = (h, model) => dataSourcesTabView(h, { model, props: h.props, queries: h.queries })

export const DataSourcesTab = DataSourcesTabDef.make({ init: () => DATA_SOURCES_TAB_ENTRY, update, view })

export const seededDataSourcesTab = (seed: Partial<DataSourcesTabModel>) =>
	DataSourcesTabDef.make({ init: () => ({ ...DATA_SOURCES_TAB_ENTRY, ...seed }), update, view })

export const dataSourcesTabLayers = [
	ListDataSources.layer,
	ReadDataSourceCatalog.layer,
	CreateDataSource.layer,
	UpdateDataSource.layer,
	TestDataSource.layer,
	RefreshDataSourceCatalog.layer,
	UpdateCatalogEntry.layer,
	DeleteDataSource.layer,
	RefreshDataSources.layer,
] as const
