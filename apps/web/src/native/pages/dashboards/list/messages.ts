// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list's messages, and the Commands that only touch the browser. */
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { readLocale } from "@maple/views/lib/locale"
import { SelectionCause } from "@maple/views/kit/Combobox"
import { Command, UiSchema } from "@effect/ui"
import { Clock, Effect, Option, Schema } from "effect"
import { WriteSync } from "../../../../page/dashboards/kit/store"
import {
	DASHBOARD_FAVORITES_EVENT,
	DASHBOARD_FAVORITES_KEY,
	readDashboardFavorites,
} from "../../../root/shell/favorites"
import { Scope } from "./data"

/** How many source panels an import turned into working widgets. */
export const ImportStats = Schema.Struct({ panels: Schema.Number, converted: Schema.Number })

/** A created dashboard: its id to open and its name for the toast. */
export const CreatedDashboard = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	/** The tool an imported file came from; `null` for Maple JSON and duplicates. */
	importedFrom: Schema.NullOr(Schema.Literals(["perses", "grafana"])),
	/** An import's conversion warnings (unsupported or changed panels). */
	warnings: Schema.Array(Schema.String),
	stats: Schema.NullOr(ImportStats),
})
export type CreatedDashboard = typeof CreatedDashboard.Type

/** A failed write: its message, and whether the API refused this one write. */
export const WriteFailure = Schema.Struct({ message: Schema.String, isRejected: Schema.Boolean })
export type WriteFailure = typeof WriteFailure.Type

export const ListMessage = UiSchema.TaggedEnum({
	/** The clock and the browser's locale, read together before the list renders. */
	ReadClock: { nowMs: Schema.Number, locale: Schema.String },
	LoadedPreferences: { favorites: Schema.Array(Schema.String), sort: Schema.String },
	/** The URL's search as last read: an outside change to `q` replaces the search input. */
	ReadRoute: { href: Schema.String, q: Schema.String },
	/** The live read answered: rows, or none within the bounded wait. */
	ChangedLive: { isUnavailable: Schema.Boolean },
	ClickedRetrySync: {},
	/** A list key from the page: J / K / arrows, Enter, Escape. */
	PressedListKey: { key: Schema.String },
	CompletedScrollFocusedRow: {},
	ChangedSearchDraft: { value: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Number },
	ChangedScope: { scope: Scope },
	ClickedClearSearch: {},
	ClickedShowAllTags: {},
	ChangedTagFilter: { selected: Schema.Array(Schema.String), cause: SelectionCause },
	PickedSort: { value: Schema.String },
	ClickedBrowseTemplates: {},
	ClickedCreate: {},
	SucceededCreate: { id: Schema.String },
	ClickedImport: {},
	ChoseImportFile: { files: Schema.Array(Schema.instanceOf(File)) },
	SucceededImport: { created: CreatedDashboard },
	FailedImport: { message: Schema.String },
	/** The import report's Close, Escape or backdrop. */
	ClosedImportReport: {},
	ClickedOpenImportedDashboard: {},
	ToggledFavorite: { id: Schema.String },
	/** A row's kebab menu picked `value` (export, duplicate, tags, delete). */
	PickedRowAction: { rowId: Schema.String, value: Schema.String },
	ExportedDashboard: {},
	FailedExport: { message: Schema.String },
	SucceededDuplicate: { created: CreatedDashboard },
	RequestedCloseDeleteDialog: {},
	ClickedConfirmDelete: {},
	SucceededDelete: { sync: WriteSync },
	FailedDelete: { failure: WriteFailure },
	SavedTags: { tags: Schema.Array(Schema.String) },
	ClosedTagEditor: {},
	SucceededSaveTags: { sync: WriteSync },
	/** A create, duplicate or tag save failed. */
	FailedWrite: { failure: WriteFailure },
})
export type ListMessage = typeof ListMessage.Type

/** The localStorage key of the default sort for a URL without `?sort`. */
const SORT_KEY = "maple.dashboards.sort"
const decodeStoredSort = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))
const encodeStoredSort = Schema.encodeSync(Schema.fromJsonString(Schema.String))
const encodeFavorites = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))

export const ReadListClock = Command.make("dashboards/ReadListClock", {}, () =>
	Effect.zipWith(Clock.currentTimeMillis, readLocale, (nowMs, locale) =>
		ListMessage.ReadClock({ nowMs, locale }),
	),
)

/** The first read of both localStorage entries. */
export const LoadListPreferences = Command.make("dashboards/LoadListPreferences", {}, () =>
	Effect.sync(() =>
		ListMessage.LoadedPreferences({
			favorites: readDashboardFavorites(),
			sort: Option.getOrElse(
				Option.flatMap(readLocalStorage(SORT_KEY), decodeStoredSort),
				() => "updated",
			),
		}),
	),
)

export const DebounceDashboardsSearch = Command.make(
	"dashboards/DebounceSearch",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), ListMessage.ElapsedSearchDebounce({ generation })),
)

/** The preference writes; the favorites event lets the shell's Pinned group follow. */
export class SaveListPreferences extends Command.Service<SaveListPreferences>()(
	"dashboards/SaveListPreferences",
	{ args: { favorites: Schema.NullOr(Schema.Array(Schema.String)), sort: Schema.NullOr(Schema.String) } },
) {
	static readonly layer = this.toLayer(({ favorites, sort }) =>
		Effect.sync(() => {
			if (favorites !== null) {
				writeLocalStorage(DASHBOARD_FAVORITES_KEY, encodeFavorites(favorites))
				window.dispatchEvent(new Event(DASHBOARD_FAVORITES_EVENT))
			}
			if (sort !== null) writeLocalStorage(SORT_KEY, encodeStoredSort(sort))
		}),
	)
}

export const IMPORT_INPUT_ID = "dashboards-import-input"

/** Opens the browser's file chooser. */
export class OpenImportPicker extends Command.Service<OpenImportPicker>()("dashboards/OpenImportPicker", {}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => {
			window.document.getElementById(IMPORT_INPUT_ID)?.click()
		}),
	)
}
