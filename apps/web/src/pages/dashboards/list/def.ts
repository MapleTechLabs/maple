/** The dashboards list's props, Model, queries and what the view and update read from them. */
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import { INITIAL_LOCALE } from "@maple/views/lib/locale"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { DashboardsSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { DashboardsSnapshot, LiveDashboardRows } from "../../../queries/dashboards"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ImportReport, ListDashboard, queryOf, type Search, sectionsOf } from "./data"
import { ListMessage } from "./messages"

export const ListProps = nativePageProps({ search: DashboardsSearch })
export type ListProps = typeof ListProps.Type

export const ListModel = Schema.Struct({
	/** The URL's search as last read: a new one resyncs the search box and drops the focus. */
	routeHref: Schema.String,
	nowMs: Schema.NullOr(Schema.Number),
	/** The locale for the header counts and dates. */
	locale: Schema.String,
	/** localStorage favorites and the stored default sort. */
	favorites: Schema.Array(Schema.String),
	storedSort: Schema.String,
	isPrefsLoaded: Schema.Boolean,
	searchDraft: Schema.String,
	searchGeneration: Schema.Number,
	/** Keys the live read: Sync again after a failed snapshot starts a fresh bounded wait. */
	syncAttempt: Schema.Number,
	/** The live list never answered in time: the HTTP snapshot is read. */
	isSnapshotRequested: Schema.Boolean,
	/** The live read has answered once: later answers are a healthy sync that clears a write failure. */
	hasLiveAnswered: Schema.Boolean,
	/** A failed write turns the list read-only with this reason. */
	persistenceError: Schema.NullOr(Schema.String),
	isCreating: Schema.Boolean,
	/** The dashboard being duplicated: a second pick of it waits for the first copy. */
	duplicatingId: Schema.NullOr(Schema.String),
	/** The dashboard the delete dialog names; it stays while the dialog closes. */
	pendingDelete: Schema.NullOr(ListDashboard),
	isDeleteOpen: Schema.Boolean,
	/** The delete is in flight: the dialog stays open, its confirm pending, until it answers. */
	isDeleting: Schema.Boolean,
	/** The dashboard whose tags are edited; each opening keys a fresh editor. */
	pendingTags: Schema.NullOr(ListDashboard),
	isTagEditorOpen: Schema.Boolean,
	tagEditorOpening: Schema.Number,
	/** The last import's report; its dialog lists the warnings. */
	importReport: Schema.NullOr(ImportReport),
	isImportReportOpen: Schema.Boolean,
	/** The keyboard-focused row, by id: the live list reorders under it. None until J or K is pressed. */
	focusedId: Schema.NullOr(Schema.String),
})
export type ListModel = typeof ListModel.Type

export const searchHref = (search: Search) => hrefOf(AppRoute.Dashboards({ search }))

export const entryModel = (search: Search): ListModel => ({
	routeHref: searchHref(search),
	nowMs: null,
	locale: INITIAL_LOCALE,
	favorites: [],
	storedSort: "updated",
	isPrefsLoaded: false,
	searchDraft: queryOf(search),
	searchGeneration: 0,
	syncAttempt: 0,
	isSnapshotRequested: false,
	hasLiveAnswered: false,
	persistenceError: null,
	isCreating: false,
	duplicatingId: null,
	pendingDelete: null,
	isDeleteOpen: false,
	isDeleting: false,
	pendingTags: null,
	isTagEditorOpen: false,
	tagEditorOpening: 0,
	importReport: null,
	isImportReportOpen: false,
	focusedId: null,
})

export const ListDef = Html.component({
	name: "DashboardsList",
	props: ListProps,
	model: ListModel,
	message: ListMessage,
	queries: {
		live: {
			query: LiveDashboardRows,
			args: ({ props, model }: { readonly props: ListProps; readonly model: ListModel }) => ({
				orgId: props.context.orgId,
				attempt: model.syncAttempt,
			}),
			// A live answer is a healthy sync; none in time reads the snapshot.
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? ListMessage.ChangedLive({ isUnavailable: result.value._tag === "Unavailable" })
					: undefined,
		},
		snapshot: {
			query: DashboardsSnapshot,
			args: ({ props, model }: { readonly props: ListProps; readonly model: ListModel }) =>
				model.isSnapshotRequested
					? { orgId: props.context.orgId, attempt: model.syncAttempt }
					: undefined,
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: { readonly props: ListProps }) =>
				props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
		},
	},
})

export type Queries = Parameters<Parameters<typeof ListDef.view>[0]>[0]["queries"]

/** The viewer's grants: every permission without Clerk, else the session's once it answers. */
export const grantsOf = (props: ListProps, queries: Queries): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

export const canEdit = (props: ListProps, queries: Queries): boolean =>
	Policy.can(grantsOf(props, queries), "dashboards:edit")

/** The live rows, or `null` while live sync has not delivered any. */
export const liveOf = (queries: Queries): ReadonlyArray<ListDashboard> | null =>
	AsyncResult.isSuccess(queries.live) && queries.live.value._tag === "Rows" ? queries.live.value.rows : null

export type Fallback =
	| Readonly<{ _tag: "Idle" }>
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Ready"; dashboards: ReadonlyArray<ListDashboard> }>
	| Readonly<{ _tag: "Failed" }>

/** The HTTP snapshot read while live sync is down. */
export const fallbackOf = (model: ListModel, queries: Queries): Fallback => {
	if (!model.isSnapshotRequested) return { _tag: "Idle" }
	const snapshot = queries.snapshot
	return AsyncResult.isSuccess(snapshot)
		? { _tag: "Ready", dashboards: snapshot.value }
		: AsyncResult.isFailure(snapshot)
			? { _tag: "Failed" }
			: { _tag: "Loading" }
}

/** Live rows win; the HTTP snapshot stands in only while the live list never answered. */
export const listedOf = (model: ListModel, queries: Queries): ReadonlyArray<ListDashboard> | null => {
	const fallback = fallbackOf(model, queries)
	return liveOf(queries) ?? (fallback._tag === "Ready" ? fallback.dashboards : null)
}

/** Reading the snapshot, so writes are off. */
export const isDegraded = (model: ListModel, queries: Queries): boolean =>
	liveOf(queries) === null && fallbackOf(model, queries)._tag === "Ready"

/** Neither the live list nor the snapshot could be read. */
export const isLoadFailed = (model: ListModel, queries: Queries): boolean =>
	liveOf(queries) === null && fallbackOf(model, queries)._tag === "Failed"

export const isReadOnly = (model: ListModel, queries: Queries): boolean =>
	model.persistenceError !== null || isDegraded(model, queries)

/** The rows on screen, starred first: what the list keys step over. */
export const focusableOf = (
	props: ListProps,
	model: ListModel,
	queries: Queries,
): ReadonlyArray<ListDashboard> => {
	const listed = listedOf(model, queries)
	if (listed === null || model.nowMs === null || !model.isPrefsLoaded) return []
	const sections = sectionsOf({ search: props.search, ...model }, listed)
	return [...sections.favorited, ...sections.others]
}

export const findListed = (model: ListModel, queries: Queries, id: string) =>
	Arr.findFirst(listedOf(model, queries) ?? [], (dashboard) => dashboard.id === id)
