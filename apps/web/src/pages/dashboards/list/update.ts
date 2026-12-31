/** The dashboards list's update: the URL owns search, tags, scope and sort; writes go through Commands. */
import { HtmlCommand } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { behindToastContent, type WriteSync } from "../model/kit/store"
import { isDashboardSortOption } from "../kit/summary"
import { focusedIndexOf, listKeyAction } from "../../../kit/list-keys"
import { AppRoute, hrefOf } from "../../../route"
import { Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { queryOf, type Search } from "./data"
import {
	canEdit,
	findListed,
	focusableOf,
	isReadOnly,
	liveOf,
	ListDef,
	type ListModel,
	searchHref,
} from "./def"
import {
	type CreatedDashboard,
	DebounceDashboardsSearch,
	OpenImportPicker,
	SaveListPreferences,
	type WriteFailure,
} from "./messages"
import { DashboardsFocusedRow } from "./view-rows"
import {
	CreateDashboard,
	DeleteListedDashboard,
	DuplicateDashboard,
	ExportDashboard,
	ImportDashboard,
	SaveDashboardTags,
} from "./writes"
import { ListMessage } from "./messages"

type Impl = Parameters<typeof ListDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const navigateSearch = ($: $, patch: Partial<Search>) =>
	Navigate.make({ url: searchHref({ ...$.props.search, ...patch }), isReplace: true })

const dashboardHref = (id: string, mode?: "edit") =>
	hrefOf(
		AppRoute.Dashboard({
			dashboardId: AppRoute.Dashboard.fields.dashboardId.make(id),
			search: mode === undefined ? {} : { mode },
		}),
	)

const open = (url: string) => Navigate.make({ url, isReplace: false })

const openWithToast = (url: string, title: string) =>
	Navigate.make({ url, isReplace: false, toast: { type: "success", title, description: "" } })

const errorToast = (title: string) => ShowToast.make({ type: "error", title, description: "" })

const behindToast = () => ShowToast.make(behindToastContent)

/** "Imported with N warnings": the first three, then "+N more". */
const warningsToast = (warnings: ReadonlyArray<string>) => ({
	type: "warning" as const,
	title: `Imported with ${countLabel(warnings.length, "warning")}`,
	description: `${Arr.join(warnings.slice(0, 3), "\n")}${warnings.length > 3 ? `\n+${Num.subtract(warnings.length, 3)} more` : ""}`,
})

const IMPORT_SOURCE_LABEL = { perses: "Perses", grafana: "Grafana" } as const

/**
 * A Grafana import that changed something stays on the list with a report of what changed;
 * any other import opens the new dashboard, its warnings in a follow-up toast.
 */
const importSucceeded = ($: $, created: CreatedDashboard) => {
	const stats = created.stats
	if (stats !== null && (created.warnings.length > 0 || stats.converted < stats.panels)) {
		const opened = $.evolve({
			importReport: { id: created.id, name: created.name, warnings: created.warnings, ...stats },
			isImportReportOpen: true,
		})
		return created.sync === "Behind" ? opened.run(behindToast()) : opened
	}
	const title =
		created.importedFrom === null
			? `Dashboard "${created.name}" imported`
			: `Dashboard "${created.name}" imported from ${IMPORT_SOURCE_LABEL[created.importedFrom]}`
	const url = dashboardHref(created.id)
	const navigated =
		created.warnings.length === 0
			? $.run(openWithToast(url, title))
			: $.run(
					Navigate.make({
						url,
						isReplace: false,
						toast: { type: "success", title, description: "" },
						followUpToast: warningsToast(created.warnings),
					}),
				)
	return created.sync === "Behind" ? navigated.run(behindToast()) : navigated
}

/**
 * A refused write (a taken name, a stale edit) only toasts. A store failure turns the list read-only;
 * the banner says so, so no toast repeats it. A list still waiting on live sync reads the HTTP snapshot
 * now, so the skeleton resolves instead of waiting out the timer.
 */
const failedWrite = ($: $, failure: WriteFailure, settled: Partial<ListModel> = {}) => {
	if (failure.isRejected)
		return $.evolve({ ...settled, isCreating: false, duplicatingId: null }).run(
			errorToast(failure.message),
		)
	return $.evolve({
		...settled,
		persistenceError: failure.message,
		isCreating: false,
		duplicatingId: null,
		isSnapshotRequested: $.model.isSnapshotRequested || liveOf($.queries) === null,
	})
}

const settledWrite = ($: $, sync: WriteSync) =>
	sync === "Behind" ? $.run(behindToast()) : $.evolve({ persistenceError: null })

/** A row menu item picked: export, duplicate, edit tags, delete. Writes need `dashboards:edit`. */
const rowAction = ($: $, rowId: string, value: string) =>
	Option.match(findListed($.model, $.queries, rowId), {
		onNone: () => $.model,
		onSome: (dashboard) => {
			const orgId = $.props.context.orgId
			if (value === "export") return $.run(ExportDashboard.make({ orgId, id: rowId }))
			if (isReadOnly($.model, $.queries) || !canEdit($.props, $.queries)) return $.model
			switch (value) {
				case "duplicate":
					return $.model.duplicatingId === rowId
						? $.model
						: $.evolve({ duplicatingId: rowId }).run(
								DuplicateDashboard.make({ orgId, id: rowId }),
							)
				case "tags":
					return $.evolve({
						pendingTags: dashboard,
						isTagEditorOpen: true,
						tagEditorOpening: Num.increment($.model.tagEditorOpening),
					})
				case "delete":
					return $.evolve({ pendingDelete: dashboard, isDeleteOpen: true })
				default:
					return $.model
			}
		},
	})

/** Enter follows the focused row's link. */
const pressedListKey = ($: $, key: string) => {
	const ids = Arr.map(focusableOf($.props, $.model, $.queries), (dashboard) => dashboard.id)
	const action = listKeyAction(key, focusedIndexOf(ids, $.model.focusedId), ids.length)
	if (action._tag === "Focus") {
		const focusedId = action.index === null ? null : (ids[action.index] ?? null)
		const next = $.evolve({ focusedId })
		return focusedId === null
			? next
			: next.run(
					HtmlCommand.scrollIntoView(
						DashboardsFocusedRow,
						() => ListMessage.CompletedScrollFocusedRow(),
						{
							block: "nearest",
						},
					),
				)
	}
	const id = action._tag === "Open" ? ids[action.index] : undefined
	return id === undefined ? $.model : $.run(open(dashboardHref(id)))
}

export const update: Update = {
	ReadClock: ($, { nowMs, locale }) => $.evolve({ nowMs, locale }),
	LoadedPreferences: ($, { favorites, sort }) =>
		$.evolve({ favorites, storedSort: sort, isPrefsLoaded: true }),
	// The search box resyncs only for a change it did not send itself; a new row set drops the focus.
	ReadRoute: ($, { href, q }) => {
		if (href === $.model.routeHref) return $.model
		const searchDraft = q === Str.trim($.model.searchDraft) ? $.model.searchDraft : q
		return $.evolve({ routeHref: href, searchDraft, focusedId: null })
	},
	// A live answer is a healthy sync: writes come back on. None in time reads the snapshot and reconnects.
	ChangedLive: ($, { isUnavailable }) =>
		!isUnavailable
			? $.evolve({
					hasLiveAnswered: true,
					persistenceError: $.model.hasLiveAnswered ? null : $.model.persistenceError,
				})
			: $.model.isSnapshotRequested
				? $.model
				: $.evolve({ isSnapshotRequested: true }).run(ReconnectOrgCollections.make({})),
	// Writes come back on, and a failed snapshot is read again after a fresh wait on the live list.
	ClickedRetrySync: ($) => {
		const isFailed =
			$.model.isSnapshotRequested && liveOf($.queries) === null && $.queries.snapshot._tag === "Failure"
		const reconnect = ReconnectOrgCollections.make({})
		return isFailed
			? $.evolve({
					persistenceError: null,
					isSnapshotRequested: false,
					syncAttempt: Num.increment($.model.syncAttempt),
				}).run(reconnect)
			: $.evolve({ persistenceError: null }).run(reconnect)
	},
	PressedListKey: ($, { key }) => pressedListKey($, key),
	CompletedScrollFocusedRow: ($) => $.model,
	ChangedSearchDraft: ($, { value }) => {
		const searchGeneration = Num.increment($.model.searchGeneration)
		return $.evolve({ searchDraft: value, searchGeneration }).run(
			DebounceDashboardsSearch.make({ generation: searchGeneration }),
		)
	},
	ElapsedSearchDebounce: ($, { generation }) => {
		if (generation !== $.model.searchGeneration) return $.model
		const trimmed = Str.trim($.model.searchDraft)
		return trimmed === queryOf($.props.search)
			? $.model
			: $.run(navigateSearch($, { q: trimmed === "" ? undefined : trimmed }))
	},
	ChangedScope: ($, { scope }) => $.run(navigateSearch($, { scope: scope === "all" ? undefined : scope })),
	ClickedClearSearch: ($) => $.evolve({ searchDraft: "" }).run(navigateSearch($, { q: undefined })),
	ClickedShowAllTags: ($) => $.run(navigateSearch($, { tags: undefined })),
	ChangedTagFilter: ($, { selected }) =>
		$.run(navigateSearch($, { tags: selected.length === 0 ? undefined : selected })),
	// The URL owns the active sort; localStorage remembers it as the next cold load's default.
	PickedSort: ($, { value }) =>
		isDashboardSortOption(value)
			? $.evolve({ storedSort: value }).run(
					navigateSearch($, { sort: value }),
					SaveListPreferences.make({ favorites: null, sort: value }),
				)
			: $.model,
	ClickedBrowseTemplates: ($) => $.run(open(hrefOf(AppRoute.DashboardsTemplates({ search: {} })))),
	ClickedCreate: ($) =>
		isReadOnly($.model, $.queries) || $.model.isCreating || !canEdit($.props, $.queries)
			? $.model
			: $.evolve({ isCreating: true }).run(CreateDashboard.make({ orgId: $.props.context.orgId })),
	SucceededCreate: ($, { id, sync }) => {
		const opened = $.evolve({ isCreating: false }).run(open(dashboardHref(id, "edit")))
		return sync === "Behind" ? opened.run(behindToast()) : opened
	},
	ClickedImport: ($) =>
		isReadOnly($.model, $.queries) || !canEdit($.props, $.queries)
			? $.model
			: $.run(OpenImportPicker.make({})),
	ChoseImportFile: ($, { files }) => {
		const file = files[0]
		return file === undefined || isReadOnly($.model, $.queries) || !canEdit($.props, $.queries)
			? $.model
			: $.run(ImportDashboard.make({ orgId: $.props.context.orgId, file }))
	},
	SucceededImport: ($, { created }) => importSucceeded($, created),
	FailedImport: ($, { message }) => $.run(errorToast(message)),
	ClosedImportReport: ($) => $.evolve({ isImportReportOpen: false }),
	ClickedOpenImportedDashboard: ($) =>
		$.model.importReport === null
			? $.model
			: $.evolve({ isImportReportOpen: false }).run(open(dashboardHref($.model.importReport.id))),
	ToggledFavorite: ($, { id }) => {
		const favorites = $.model.favorites.includes(id)
			? Arr.filter($.model.favorites, (favorite) => favorite !== id)
			: [...$.model.favorites, id]
		return $.evolve({ favorites }).run(SaveListPreferences.make({ favorites, sort: null }))
	},
	PickedRowAction: ($, { rowId, value }) => rowAction($, rowId, value),
	ExportedDashboard: ($) => $.model,
	FailedExport: ($, { message }) => $.run(errorToast(message)),
	SucceededDuplicate: ($, { created }) =>
		$.evolve({ duplicatingId: null }).run(
			openWithToast(dashboardHref(created.id), `Duplicated as "${created.name}"`),
		),
	RequestedCloseDeleteDialog: ($) => ($.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false })),
	ClickedConfirmDelete: ($) => {
		const pending = $.model.pendingDelete
		if (pending === null || $.model.isDeleting) return $.model
		if (isReadOnly($.model, $.queries) || !canEdit($.props, $.queries))
			return $.evolve({ isDeleteOpen: false })
		return $.evolve({ isDeleting: true }).run(
			DeleteListedDashboard.make({ orgId: $.props.context.orgId, id: pending.id }),
		)
	},
	// `pendingDelete` stays: the closing dialog still names the dashboard.
	SucceededDelete: ($, { sync }) =>
		sync === "Behind"
			? $.evolve({ isDeleteOpen: false, isDeleting: false }).run(behindToast())
			: $.evolve({ isDeleteOpen: false, isDeleting: false, persistenceError: null }),
	FailedDelete: ($, { failure }) => failedWrite($, failure, { isDeleteOpen: false, isDeleting: false }),
	SavedTags: ($, { tags }) => {
		const pending = $.model.pendingTags
		const closed = { isTagEditorOpen: false, pendingTags: null }
		return pending === null || isReadOnly($.model, $.queries) || !canEdit($.props, $.queries)
			? $.evolve(closed)
			: $.evolve(closed).run(
					SaveDashboardTags.make({ orgId: $.props.context.orgId, id: pending.id, tags }),
				)
	},
	ClosedTagEditor: ($) => $.evolve({ isTagEditorOpen: false }),
	SucceededSaveTags: ($, { sync }) => settledWrite($, sync),
	FailedWrite: ($, { failure }) => failedWrite($, failure),
}
