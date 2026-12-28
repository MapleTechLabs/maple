/**
 * `/users`' URL search and what it asks the API for: the reads' inputs under the window and the
 * org pin, the links a row opens, and the edits the rail and toolbar make to the search.
 */
import { USERS_SEARCH_MAX_LENGTH } from "@maple/web-data/warehouse/users"
import { Array as Arr, String as Str, Option, Record as Rec } from "effect"
import type { TimeWindow } from "../../data/time-range"
import { DAY_RANGE_PRESET_VALUES, PRESET_VALUES, type PresetValue } from "../../kit/time-controls"
import { AppRoute, hrefOf } from "../../route"
import type { UsersSearch } from "../../route/search"
import type { RetentionInterval } from "../../queries/users"
import { DEFAULT_INTERVAL } from "./analytics"
import { resolveUsersWindow, usersSearch } from "./window"

export type Search = typeof UsersSearch.Type

/** The page's tabs, in order: the numbers, the people behind them, and their groups. */
export const USERS_VIEWS = ["overview", "people", "groups"] as const
export type UsersView = (typeof USERS_VIEWS)[number]

export const DEFAULT_PRESET: PresetValue = "1w"
/** The window the empty directory offers when the selected one holds no users. */
export const WIDE_PRESET: PresetValue = "1mo"

/** Retention needs weeks of cohorts, so the overview opens on a quarter. */
export const OVERVIEW_PRESET: PresetValue = "3mo"

/** A preset both the overview and the lists offer, as the overview spells it. */
const OVERVIEW_SPELLING: Rec.ReadonlyRecord<string, PresetValue> = { "1w": "1w", "2w": "2w", "1mo": "30d" }

/** The same presets, as the lists spell them. */
const LIST_SPELLING: Rec.ReadonlyRecord<string, PresetValue> = { "1w": "1w", "2w": "2w", "30d": "1mo" }

/** A preset the overview cannot count whole days or weeks in: `24h`, `3d`. */
const isListPreset = (preset: string | undefined): boolean =>
	preset !== undefined &&
	Arr.some(PRESET_VALUES, (offered) => offered === preset) &&
	Option.isNone(Rec.get(OVERVIEW_SPELLING, preset)) &&
	!Arr.some(DAY_RANGE_PRESET_VALUES, (offered) => offered === preset)

/** Whether the search holds a pick only the lists have: a link from before the overview led. */
const hasListPicks = (search: Search): boolean =>
	isListPreset(search.timePreset) ||
	search.q !== undefined ||
	search.hasErrors === true ||
	search.hasReplay === true ||
	(search.groups ?? []).length > 0

/** The tab a URL opens. Links older than the tabs name none, so they open the list they were made on. */
export const viewOf = (search: Search): UsersView => {
	switch (search.view) {
		case "overview":
		case "analytics":
			return "overview"
		case "people":
		case "groups":
			return search.view
		case undefined:
			return search.groupBy === "group" ? "groups" : hasListPicks(search) ? "people" : "overview"
	}
}

export const isOverview = (search: Search): boolean => viewOf(search) === "overview"

/** The search's preset as the tab's picker spells it; one the tab does not know stays as it is. */
const spelledPreset = (view: UsersView, preset: string | undefined): string | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(preset), (named) =>
			Option.getOrElse(
				Rec.get(view === "overview" ? OVERVIEW_SPELLING : LIST_SPELLING, named),
				() => named,
			),
		),
	)

/** The URL's search with its tab named, so an edit to a filter never changes the tab. */
export const pageSearch = (raw: Search): Search => {
	const search = usersSearch(raw)
	const view = viewOf(search)
	return { ...search, view, groupBy: undefined, timePreset: spelledPreset(view, search.timePreset) }
}

/** The range a tab opens on when the URL names none. */
export const defaultPresetOf = (search: Search): PresetValue =>
	isOverview(search) ? OVERVIEW_PRESET : DEFAULT_PRESET

export const intervalOf = (search: Search): RetentionInterval => search.interval ?? DEFAULT_INTERVAL

/** Users the directory reads in one go. */
export const USERS_LIMIT = 200

/** The namespaces in effect: the org-global pin wins over the rail's picks (as on traces). */
export const namespaceScope = (search: Search, pinnedNamespace: string | null): ReadonlyArray<string> =>
	pinnedNamespace !== null ? [pinnedNamespace] : (search.namespaces ?? [])

/** The facets' and the summary's scope: the org pin only, never the rail's picks. */
export const pinScope = (pinnedNamespace: string | null): ReadonlyArray<string> =>
	pinnedNamespace === null ? [] : [pinnedNamespace]

/** The facets' inputs: the window and the pin only, so a rail pick never refetches the facets. */
export const facetsInputs = (window: TimeWindow, pinnedNamespace: string | null) => ({
	startTime: window.startTime,
	endTime: window.endTime,
	namespaces: pinScope(pinnedNamespace),
})

/** The facets the People tab opens on: what an empty overview asks before it says nobody is identified. */
export const peopleFacetsInputs = (nowMs: number, timeZone: string, pinnedNamespace: string | null) =>
	facetsInputs(
		resolveUsersWindow(
			{ startTime: undefined, endTime: undefined, preset: DEFAULT_PRESET, snap: true, timeZone },
			nowMs,
		),
		pinnedNamespace,
	)

/** The typed search as the API takes it: trimmed, cut to its 200-character cap, absent when blank. */
const searchText = (q: string | undefined): string | undefined => {
	const text = Str.trim(Str.slice(0, USERS_SEARCH_MAX_LENGTH)(Str.trim(q ?? "")))
	return text === "" ? undefined : text
}

/** The most namespace or group picks the API takes; a longer shared URL drops the rest. */
const USERS_PICKS_MAX = 50

/** The longest group id the API takes; a hand-edited URL's longer pick is dropped, not sent. */
const GROUP_ID_MAX_LENGTH = 500

const validGroups = (groups: ReadonlyArray<string>): ReadonlyArray<string> =>
	Arr.take(
		Arr.filter(groups, (group) => group.length > 0 && group.length <= GROUP_ID_MAX_LENGTH),
		USERS_PICKS_MAX,
	)

/** The list's inputs: the window, the namespace scope, the search, the toggles and the group picks. */
export const listInputs = (search: Search, window: TimeWindow, pinnedNamespace: string | null) => ({
	startTime: window.startTime,
	endTime: window.endTime,
	namespaces: Arr.take(namespaceScope(search, pinnedNamespace), USERS_PICKS_MAX),
	search: searchText(search.q),
	hasErrors: search.hasErrors === true ? true : undefined,
	hasReplay: search.hasReplay === true ? true : undefined,
	groups: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(search.groups), validGroups)),
	limit: USERS_LIMIT,
})

/** The group view's inputs: the list's filters, no page size. */
export const groupsInputs = (search: Search, window: TimeWindow, pinnedNamespace: string | null) => {
	const { limit: _limit, ...inputs } = listInputs(search, window, pinnedNamespace)
	return inputs
}

/** The summary strip's read for one picked group: its whole size, so only the window and scope narrow it. */
export const groupStatsInputs = (search: Search, window: TimeWindow, pinnedNamespace: string | null) => {
	const {
		search: _search,
		hasErrors: _errors,
		hasReplay: _replay,
		...inputs
	} = groupsInputs(search, window, pinnedNamespace)
	return inputs
}

/** Whether the directory shows one row per group instead of per user. */
export const isGrouped = (search: Search): boolean => viewOf(search) === "groups"

/** The one group the list is narrowed to, whose numbers the summary strip shows; else `null`. */
export const pickedGroup = (search: Search): string | null => {
	const [only, ...rest] = search.groups ?? []
	return only !== undefined && rest.length === 0 ? only : null
}

/** The group view reads over the list's filters; a list narrowed to one group reads its whole size. */
export const groupsReadInputs = (search: Search, window: TimeWindow, pinnedNamespace: string | null) =>
	isGrouped(search)
		? groupsInputs(search, window, pinnedNamespace)
		: groupStatsInputs(search, window, pinnedNamespace)

/**
 * The directory's reads under `window`: only the view on screen reads, and a list narrowed to one
 * group reads the group view too, as that one row is the strip's numbers. `undefined` reads nothing.
 */
export const directoryReads = (
	search: Search,
	window: TimeWindow,
	orgId: string,
	pinnedNamespace: string | null,
) => ({
	list: isGrouped(search) ? undefined : { orgId, ...listInputs(search, window, pinnedNamespace) },
	groups:
		isGrouped(search) || pickedGroup(search) !== null
			? { orgId, ...groupsReadInputs(search, window, pinnedNamespace) }
			: undefined,
	facets: { orgId, ...facetsInputs(window, pinnedNamespace) },
})

/** The longest service name the API takes; a hand-edited URL's longer pick is dropped, not sent. */
const SERVICE_NAME_MAX_LENGTH = 255

/** The services the overview is narrowed to; picks the API would refuse are dropped. */
export const serviceScope = (search: Search): ReadonlyArray<string> =>
	Arr.take(
		Arr.filter(
			search.services ?? [],
			(service) => service.length > 0 && service.length <= SERVICE_NAME_MAX_LENGTH,
		),
		USERS_PICKS_MAX,
	)

/** Whether the rail narrows the overview (the pin is the org's, not the page's). */
export const isScoped = (search: Search): boolean =>
	(search.namespaces ?? []).length > 0 || serviceScope(search).length > 0

/**
 * The overview's reads under `window`; none on the lists. The numbers follow the
 * namespaces in effect and the picked services; the rail's own counts follow the pin alone, so a
 * pick never empties the list it was made from.
 */
export const overviewReads = (
	search: Search,
	window: TimeWindow,
	orgId: string,
	pinnedNamespace: string | null,
) => {
	if (!isOverview(search))
		return { activity: undefined, retention: undefined, lifecycle: undefined, scopes: undefined }
	const inputs = {
		orgId,
		startTime: window.startTime,
		endTime: window.endTime,
		namespaces: Arr.take(namespaceScope(search, pinnedNamespace), USERS_PICKS_MAX),
		services: serviceScope(search),
	}
	return {
		scopes: { orgId, ...facetsInputs(window, pinnedNamespace) },
		activity: inputs,
		retention: { ...inputs, interval: intervalOf(search) },
		lifecycle: { ...inputs, interval: intervalOf(search) },
	}
}

/**
 * The range a tab keeps when `search` moves to it. The lists share theirs. The overview counts whole
 * days up to a year and the lists hours up to a month, so only a preset both offer crosses over.
 */
const rangeFor = (view: UsersView, search: Search) => {
	if ((view === "overview") === isOverview(search)) return {}
	return {
		startTime: undefined,
		endTime: undefined,
		timePreset: Option.getOrUndefined(
			Option.flatMap(Option.fromUndefinedOr(search.timePreset), (preset) =>
				Rec.get(view === "overview" ? OVERVIEW_SPELLING : LIST_SPELLING, preset),
			),
		),
	}
}

/** A tab's link. It keeps every pick, its own and the other tabs', so a round trip loses none. */
export const viewHref = (view: UsersView, search: Search): string =>
	searchHref({ ...search, ...rangeFor(view, search), view })

/** `/users` on `search`; the overview is the bare URL's tab, so it is named only when it must be. */
export const searchHref = (search: Search): string => {
	const view = viewOf(search)
	const isImplied = view === "overview" && !hasListPicks(search)
	return hrefOf(
		AppRoute.Users({
			search: { ...search, view: isImplied ? undefined : view, groupBy: undefined },
		}),
	)
}

/** The directory listing one group's users: the group view's filters, that group picked. */
export const groupUsersHref =
	(search: Search) =>
	(groupId: string): string =>
		searchHref({ ...search, view: "people", groups: [groupId] })

/** The user page a directory row links to, over the directory's window and its one picked namespace. */
export const userHref =
	(search: Search) =>
	(userId: string): string =>
		hrefOf(
			AppRoute.UserDetail({
				userId,
				search: {
					// The page scopes to one namespace, so several picks still open on all of them.
					namespace: search.namespaces?.length === 1 ? search.namespaces[0] : undefined,
					startTime: search.startTime,
					endTime: search.endTime,
					timePreset: search.timePreset,
				},
			}),
		)

/** A typed query as the URL keeps it: trimmed, absent when blank. */
export const textValue = (text: string): string | undefined => {
	const trimmed = Str.trim(text)
	return trimmed === "" ? undefined : trimmed
}

/** A list param with `name` added or removed; an empty list leaves the URL. */
export const toggled = (
	list: ReadonlyArray<string> | undefined,
	name: string,
): ReadonlyArray<string> | undefined => {
	const current = list ?? []
	const next = Arr.contains(current, name)
		? Arr.filter(current, (each) => each !== name)
		: [...current, name]
	return next.length === 0 ? undefined : next
}

/**
 * Clears the rail on screen: the overview's namespaces and services, or the lists' toggles and
 * picks. The other tabs' picks, the search and the time range stay.
 */
export const clearedFilters = (search: Search): Search =>
	isOverview(search)
		? { ...search, namespaces: undefined, services: undefined }
		: {
				...search,
				hasErrors: undefined,
				hasReplay: undefined,
				namespaces: undefined,
				groups: undefined,
			}
