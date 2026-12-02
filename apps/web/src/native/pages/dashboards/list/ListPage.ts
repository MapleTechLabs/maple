// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/dashboards`: the org's dashboards, starred first, with search, tags, scope and sort in the URL. */
import { SnapshotBanner } from "../kit/SnapshotBanner"
import { Component, Subscription } from "@effect/ui"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Stream } from "effect"
import { listKeys } from "../../../../page/kit/list-keys"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DashboardsSnapshot, LiveDashboardRows } from "../../../queries/dashboards"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { TagEditor, TagEditorEvents } from "../kit/TagEditor"
import { collectTags, isFilteringOf, type ListDashboard, sectionsOf, sortOf } from "./data"
import {
	entryModel,
	focusableOf,
	grantsOf,
	isDegraded,
	isLoadFailed,
	isReadOnly,
	ListDef,
	type ListModel,
	listedOf,
	searchHref,
} from "./def"
import {
	ListMessage,
	LoadListPreferences,
	OpenImportPicker,
	ReadListClock,
	SaveListPreferences,
} from "./messages"
import { update } from "./update"
import {
	DeleteDialog,
	FirstRunEmpty,
	ImportReportDialog,
	MatchLine,
	NothingMatched,
	NothingStarred,
	othersHeaderClass,
	TAG_EDITOR_ID,
} from "./view-body"
import { Actions, HeaderSummary, ListLoadError, PersistenceBanner, readOnlyReason } from "./view-header"
import { ListSectionHeader } from "../kit/list-parts"
import { DashboardRow, ListSkeleton, type RowContext } from "./view-rows"
import { rowMenuEntries, Toolbar } from "./view-toolbar"
import {
	CreateDashboard,
	DeleteListedDashboard,
	DuplicateDashboard,
	ExportDashboard,
	ImportDashboard,
	SaveDashboardTags,
} from "./writes"

type Impl = Parameters<typeof ListDef.make>[0]
type H = Parameters<Impl["view"]>[0]

const BREADCRUMBS = [{ label: "Dashboards", isPageHeading: true }] as const

/** The toolbar, the filter readout, the favorites and the rest, or the empty state that fits. */
const ListBody = (h: H, model: ListModel, dashboards: ReadonlyArray<ListDashboard>, nowMs: number) => {
	const props = h.props
	const grants = grantsOf(props, h.queries)
	const readOnly = isReadOnly(model, h.queries)
	const sections = sectionsOf({ search: props.search, ...model }, dashboards)
	const allTags = collectTags(dashboards)
	const context: RowContext = {
		nowMs,
		timeZone: props.context.timeZone,
		focusedId: model.focusedId,
		menuEntries: rowMenuEntries(grants, readOnly),
	}
	const body =
		dashboards.length === 0
			? [FirstRunEmpty(h, grants, readOnly)]
			: sections.matched === 0
				? [NothingMatched(h, props.search)]
				: sections.scoped === 0
					? [NothingStarred(h)]
					: [
							...(sections.favorited.length === 0
								? []
								: [
										ListSectionHeader(h, {
											title: "Favorites",
											count: sections.favorited.length,
											note: "on this device only",
										}),
										...Arr.map(sections.favorited, (dashboard) =>
											DashboardRow(h, context, dashboard, true),
										),
									]),
							...(sections.others.length === 0
								? []
								: [
										ListSectionHeader(h, {
											title: "All dashboards",
											count: sections.others.length,
											className: othersHeaderClass(sections.favorited.length > 0),
										}),
										...Arr.map(sections.others, (dashboard) =>
											DashboardRow(h, context, dashboard, false),
										),
									]),
						]
	const pendingTags = model.pendingTags
	return VStack(h, { className: "shrink-0 pb-6" }).children(
		Toolbar(h, {
			search: props.search,
			searchDraft: model.searchDraft,
			sort: sortOf(props.search, model.storedSort),
			allTags,
			total: dashboards.length,
			scoped: sections.scoped,
		}),
		isFilteringOf(props.search) &&
			dashboards.length > 0 &&
			MatchLine(h, sections.matched, dashboards.length),
		body,
		pendingTags !== null &&
			TagEditor(h, {
				key: `tag-editor-${model.tagEditorOpening}`,
				props: {
					id: TAG_EDITOR_ID,
					open: model.isTagEditorOpen,
					name: pendingTags.name,
					tags: pendingTags.tags,
					allTags,
				},
				onEmit: (event) =>
					TagEditorEvents.match(event, {
						Saved: ({ tags }) => ListMessage.SavedTags({ tags }),
						Closed: () => ListMessage.ClosedTagEditor(),
					}),
			}),
		DeleteDialog(h, {
			pending: model.pendingDelete,
			isOpen: model.isDeleteOpen,
			isDeleting: model.isDeleting,
		}),
		ImportReportDialog(h, model.importReport, model.isImportReportOpen),
	)
}

const view: Impl["view"] = (h, model) => {
	const props = h.props
	const queries = h.queries
	const listed = listedOf(model, queries)
	const nowMs = model.nowMs
	const isReady = listed !== null && nowMs !== null && model.isPrefsLoaded
	const isFailed = isLoadFailed(model, queries)
	const reason = readOnlyReason({
		persistenceError: model.persistenceError,
		isDegraded: isDegraded(model, queries),
		isLoadFailed: isFailed,
	})
	// The counts join the page line once the list is in.
	const description = h.span.children(
		"Charts and tables over your telemetry, saved as boards.",
		isReady && [
			" ",
			h.span.children(
				HeaderSummary(h, listed, { nowMs, timeZone: props.context.timeZone, locale: model.locale }),
			),
		],
	)
	return DashboardPage(
		h,
		{
			title: "Dashboards",
			description,
			actions: Actions(h, grantsOf(props, queries), reason, listed !== null && listed.length > 0),
			sticky: PersistenceBanner(h, model.persistenceError, isFailed),
		},
		isFailed
			? [ListLoadError(h, reason !== null)]
			: [
					isDegraded(model, queries) && SnapshotBanner(h, "this", ListMessage.ClickedRetrySync()),
					isReady ? ListBody(h, model, listed, nowMs) : ListSkeleton(h),
				],
	)
}

const subscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs(BREADCRUMBS),
	Subscription.make("dashboards-route", searchHref($.props.search), (href) =>
		Stream.make(ListMessage.ReadRoute({ href, q: $.props.search.q ?? "" })),
	),
	// The list's keys while it shows rows; an open menu or dialog keeps its own.
	Subscription.make(
		"dashboards-list-keys",
		focusableOf($.props, $.model, $.queries).length > 0,
		(hasRows) =>
			hasRows
				? listKeys({
						toMessage: (key) => ListMessage.PressedListKey({ key }),
						isBlocked: () => isDialogOpen() || document.querySelector('[role="menu"]') !== null,
					})
				: Stream.empty,
	),
]

const impl = { update, view, subscriptions } satisfies Omit<Impl, "init">

/** On entry: the clock and the stored preferences; rows and grants are queries. */
export const ListPageNoDeps = ListDef.make({
	...impl,
	init: ($) => $.set(entryModel($.props.search)).run(ReadListClock.make({}), LoadListPreferences.make({})),
})

/** The page entered with its Model already moved (a dialog open, a fixed clock), for parity tests and the lab. */
export const seededListPage = (seed: Partial<ListModel>) =>
	ListDef.make({ ...impl, init: ($) => $.set({ ...entryModel($.props.search), ...seed }) })

/** Every Command and query the page runs; fixtures replace the reads and writes. */
export const listPageLayers = [
	LiveDashboardRows.layer,
	DashboardsSnapshot.layer,
	ReadSessionGrants.layer,
	SaveListPreferences.layer,
	OpenImportPicker.layer,
	CreateDashboard.layer,
	DuplicateDashboard.layer,
	ExportDashboard.layer,
	ImportDashboard.layer,
	DeleteListedDashboard.layer,
	SaveDashboardTags.layer,
] as const

export const ListPage = ListPageNoDeps.pipe(Component.provide([...listPageLayers, ...appRequestsLayer]))
