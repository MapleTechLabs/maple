import { SEARCH_DEBOUNCE } from "@maple/views/data/timing"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { Clock, Effect, Option, Result, Schema, Array as Arr } from "effect"
import { Command, Dom } from "foldkit"
import { File as FoldkitFile } from "foldkit/file"
import { trackProduct } from "../../../data/analytics"
import { MapleApiV2Client } from "../../../platform/api-clients"
import {
	DASHBOARD_FAVORITES_EVENT,
	DASHBOARD_FAVORITES_KEY,
	readDashboardFavorites,
} from "../../../shell/favorites"
import {
	createPayload,
	downloadPortable,
	isGrafanaDashboardJson,
	isPersesDashboardJson,
	type PortableDashboard,
	parsePortable,
	toPortable,
} from "../kit/portable"
import {
	awaitTxid,
	DashboardConflictError,
	DashboardUnreadableError,
	deleteDashboard,
	errorMessageOf,
	mutateDashboard,
	readDocument,
} from "../kit/store"
import { readLocale } from "@maple/views/lib/locale"
import type { V2Dashboard } from "@maple/domain/http/v2"
import { documentOf } from "../view/command-history"
import { toListDashboard } from "./derive"
import { Message, type WriteFailure } from "./message"
import { fetchSessionGrants } from "../../kit/session-grants"

/** The localStorage key of the default sort for a URL without `?sort`. */
const SORT_KEY = "maple.dashboards.sort"
const decodeStoredSort = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))
const encodeStoredSort = Schema.encodeSync(Schema.fromJsonString(Schema.String))
const encodeFavorites = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeImportJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

/** The picked import file could not be read. */
export class DashboardImportFileError extends Schema.TaggedError<DashboardImportFileError>()(
	"@maple/web/dashboards/DashboardImportFileError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

export const ReadClock = Command.define("ReadDashboardsListClock", {
	messages: [Message.CompletedReadClock],
	execute: Effect.zipWith(Clock.currentTimeMillis, readLocale, (nowMs, locale) =>
		Message.CompletedReadClock({ nowMs, locale }),
	),
})

/** A picked tag keeps focus in the filter's search, as Base UI's items do. */
export const FocusTagSearch = Command.define("FocusDashboardsTagSearch", {
	args: { id: Schema.String },
	messages: [Message.CompletedFocusTagSearch],
	execute: ({ id }) =>
		Dom.focus(`#${CSS.escape(id)}`).pipe(Effect.ignore, Effect.as(Message.CompletedFocusTagSearch())),
})

/** The first read of both localStorage entries. */
export const LoadPreferences = Command.define("LoadDashboardsPreferences", {
	messages: [Message.CompletedLoadPreferences],
	execute: Effect.sync(() =>
		Message.CompletedLoadPreferences({
			favorites: readDashboardFavorites(),
			sort: Option.getOrElse(
				Option.flatMap(readLocalStorage(SORT_KEY), decodeStoredSort),
				() => "updated",
			),
		}),
	),
})

/** The preference writes; the favorites event lets the shell's Pinned group follow. */
export const SavePreferences = Command.define("SaveDashboardsPreferences", {
	args: { favorites: Schema.NullOr(Schema.Array(Schema.String)), sort: Schema.NullOr(Schema.String) },
	messages: [Message.CompletedSavePreferences],
	execute: ({ favorites, sort }) =>
		Effect.sync(() => {
			if (favorites !== null) {
				writeLocalStorage(DASHBOARD_FAVORITES_KEY, encodeFavorites(favorites))
				window.dispatchEvent(new Event(DASHBOARD_FAVORITES_EVENT))
			}
			if (sort !== null) writeLocalStorage(SORT_KEY, encodeStoredSort(sort))
			return Message.CompletedSavePreferences()
		}),
})

/** Opens the browser's file chooser. */
export const OpenImportPicker = Command.define("OpenDashboardImportPicker", {
	messages: [Message.CompletedOpenImportPicker],
	execute: Effect.sync(() => {
		window.document.getElementById("dashboards-import-input")?.click()
		return Message.CompletedOpenImportPicker()
	}),
})

export const WaitSearchDebounce = Command.define("WaitDashboardsSearchDebounce", {
	args: { generation: Schema.Number },
	messages: [Message.ElapsedSearchDebounce],
	execute: ({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), Message.ElapsedSearchDebounce({ generation })),
})

/** Create, then wait for the txid on the shape stream; the new id. */
const createFromPortable = (orgId: string, portable: PortableDashboard) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const created = yield* client.dashboards.create({ payload: yield* createPayload(portable) })
		// Blank, imported or duplicated: every create is one `dashboard_created`.
		yield* trackProduct("dashboard_created", { widgets: portable.widgets.length })
		yield* awaitTxid(orgId, created.txid)
		return { id: created.id, name: created.name, importedFrom: null, warnings: [], stats: null }
	})

const toResult = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.result(Effect.mapError(effect, (error) => errorMessageOf(error)))

/** A v2 error envelope for a refused request: invalid, missing or conflicting, not auth or outage. */
const isRefusalEnvelope = Schema.is(
	Schema.Struct({
		error: Schema.Struct({
			type: Schema.Literals(["invalid_request_error", "not_found_error", "conflict_error"]),
			message: Schema.String,
		}),
	}),
)

/** The refusal's own message (name taken, conflict), found anywhere down the `cause` chain. */
export const refusalMessageOf = (error: unknown, depth = 0): Option.Option<string> => {
	if (depth > 5 || typeof error !== "object" || error === null) return Option.none()
	if (isRefusalEnvelope(error)) return Option.some(error.error.message)
	return "cause" in error ? refusalMessageOf(error.cause, depth + 1) : Option.none()
}

/** The API refused this write (anywhere down the `cause` chain): the store itself is still healthy. */
export const isRejected = (error: unknown, depth = 0): boolean => {
	if (depth > 5 || typeof error !== "object" || error === null) return false
	if (
		Schema.is(DashboardUnreadableError)(error) ||
		Schema.is(DashboardConflictError)(error) ||
		isRefusalEnvelope(error)
	)
		return true
	return "cause" in error && isRejected(error.cause, depth + 1)
}

const toWriteResult = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.result(
		Effect.mapError(effect, (error): WriteFailure => ({
			message: Option.getOrElse(refusalMessageOf(error), () => errorMessageOf(error)),
			isRejected: isRejected(error),
		})),
	)

export const CreateDashboard = Command.define("CreateDashboard", {
	args: { orgId: Schema.String },
	messages: [Message.CompletedCreateDashboard],
	execute: ({ orgId }) =>
		Effect.map(
			toWriteResult(
				createFromPortable(orgId, {
					name: "Untitled Dashboard",
					timeRange: { type: "relative", value: "12h" },
					widgets: [],
				}),
			),
			(result) =>
				Message.CompletedCreateDashboard({ result: Result.map(result, (created) => created.id) }),
		),
})

/** The dashboard's portable form re-imported as "<name> copy". */
export const DuplicateDashboard = Command.define("DuplicateDashboard", {
	args: { orgId: Schema.String, id: Schema.String },
	messages: [Message.CompletedDuplicateDashboard],
	execute: ({ orgId, id }) =>
		Effect.map(
			toWriteResult(
				Effect.flatMap(readDocument(orgId, id), (document) =>
					createFromPortable(orgId, { ...toPortable(document), name: `${document.name} copy` }),
				),
			),
			(result) => Message.CompletedDuplicateDashboard({ result }),
		),
})

export const ExportDashboard = Command.define("ExportDashboard", {
	args: { orgId: Schema.String, id: Schema.String },
	messages: [Message.CompletedExportDashboard],
	execute: ({ orgId, id }) =>
		readDocument(orgId, id).pipe(
			Effect.flatMap(downloadPortable),
			Effect.match({
				onFailure: (error) => Message.CompletedExportDashboard({ error: errorMessageOf(error) }),
				onSuccess: () => Message.CompletedExportDashboard({ error: null }),
			}),
		),
})

/** A Perses or Grafana dashboard goes to its import endpoint, anything else must be portable. */
export const ImportDashboard = Command.define("ImportDashboard", {
	args: { orgId: Schema.String, file: FoldkitFile },
	messages: [Message.CompletedImportDashboard],
	execute: ({ orgId, file }) =>
		Effect.map(
			toResult(
				Effect.gen(function* () {
					const raw = yield* Effect.tryPromise({
						try: () => file.text(),
						catch: (cause) =>
							new DashboardImportFileError({
								message: "Could not read the dashboard file",
								cause,
							}),
					})
					const parsed = yield* decodeImportJson(raw)
					if (isPersesDashboardJson(parsed)) {
						const client = yield* MapleApiV2Client
						const imported = yield* client.dashboards.importPerses({
							payload: { dashboard: parsed },
						})
						yield* awaitTxid(orgId, imported.dashboard.txid)
						return {
							id: imported.dashboard.id,
							name: imported.dashboard.name,
							importedFrom: "perses" as const,
							warnings: imported.warnings,
							stats: null,
						}
					}
					if (isGrafanaDashboardJson(parsed)) {
						const client = yield* MapleApiV2Client
						const imported = yield* client.dashboards.importGrafana({
							payload: { dashboard: parsed },
						})
						yield* awaitTxid(orgId, imported.dashboard.txid)
						return {
							id: imported.dashboard.id,
							name: imported.dashboard.name,
							importedFrom: "grafana" as const,
							warnings: imported.warnings,
							stats: imported.stats,
						}
					}
					const portable = yield* parsePortable(parsed)
					return yield* createFromPortable(orgId, portable)
				}),
			),
			(result) => Message.CompletedImportDashboard({ result }),
		),
})

export const DeleteDashboard = Command.define("DeleteDashboard", {
	args: { orgId: Schema.String, id: Schema.String },
	messages: [Message.CompletedDeleteDashboard],
	execute: ({ orgId, id }) =>
		Effect.map(toWriteResult(deleteDashboard(orgId, id)), (result) =>
			Message.CompletedDeleteDashboard({ result }),
		),
})

export const SaveTags = Command.define("SaveDashboardTags", {
	args: { orgId: Schema.String, id: Schema.String, tags: Schema.Array(Schema.String) },
	messages: [Message.CompletedSaveTags],
	execute: ({ orgId, id, tags }) =>
		Effect.map(
			toWriteResult(
				mutateDashboard(orgId, id, (document, nowIso) => ({ ...document, tags, updatedAt: nowIso })),
			),
			(result) => Message.CompletedSaveTags({ result }),
		),
})

/** The HTTP fallback's page size and ceiling (`LIST_LIMIT_MAX`, 20 pages). */
const FALLBACK_PAGE_SIZE = 100
const FALLBACK_MAX_PAGES = 20

/** The cursor-paginated list, newest-updated first, walked page by page. */
const listPages = (
	client: MapleApiV2Client["Service"],
	cursor: string | null,
	page: number,
	read: ReadonlyArray<V2Dashboard>,
): Effect.Effect<
	ReadonlyArray<V2Dashboard>,
	Effect.Error<ReturnType<MapleApiV2Client["Service"]["dashboards"]["list"]>>
> =>
	Effect.flatMap(
		client.dashboards.list({
			query: cursor === null ? { limit: FALLBACK_PAGE_SIZE } : { limit: FALLBACK_PAGE_SIZE, cursor },
		}),
		(response) => {
			const all = [...read, ...response.data]
			return !response.has_more || response.next_cursor === null || page + 1 >= FALLBACK_MAX_PAGES
				? Effect.succeed(all)
				: listPages(client, response.next_cursor, page + 1, all)
		},
	)

const FALLBACK_TIMEOUT = "10 seconds"

/** The list over plain HTTP while the shape stream is down. */
export const FetchDashboardsFallback = Command.define("FetchDashboardsFallback", {
	args: { orgId: Schema.String },
	messages: [Message.CompletedFetchFallback],
	execute: ({ orgId }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			const dashboards = yield* listPages(client, null, 0, [])
			const documents = yield* Effect.forEach(dashboards, (dashboard) =>
				Effect.option(documentOf(dashboard)),
			)
			return Arr.flatMap(documents, (document) => Option.toArray(Option.map(document, toListDashboard)))
		}).pipe(
			// A hung snapshot read gives up too, so the list lands on its error state.
			Effect.timeout(FALLBACK_TIMEOUT),
			Effect.mapError(errorMessageOf),
			Effect.result,
			Effect.map((result) => Message.CompletedFetchFallback({ orgId, result })),
		),
})

export const FetchListSession = fetchSessionGrants("FetchDashboardsSession", Message.CompletedFetchSession)
