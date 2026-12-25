/**
 * `/users`' URL search and what it asks the API for: the reads' inputs under the window and the
 * org pin, the links a row opens, and the edits the rail and toolbar make to the search.
 */
import { USERS_SEARCH_MAX_LENGTH } from "@maple/web-data/warehouse/users"
import { Array as Arr, String as Str, Option } from "effect"
import type { TimeWindow } from "../../data/time-range"
import type { PresetValue } from "../../kit/time-controls"
import { AppRoute, hrefOf } from "../../route"
import type { UsersSearch } from "../../route/search"
import type { RetentionInterval } from "../../queries/users"
import { DEFAULT_LIFECYCLE_INTERVAL, DEFAULT_RETENTION_INTERVAL } from "./analytics"

export type Search = typeof UsersSearch.Type

export const DEFAULT_PRESET: PresetValue = "1w"
/** The window the empty directory offers when the selected one holds no users. */
export const WIDE_PRESET: PresetValue = "1mo"

/** Retention needs weeks of cohorts, so the analytics view opens on a quarter. */
export const ANALYTICS_PRESET: PresetValue = "3mo"

/** Whether the page shows analytics instead of the directory. */
export const isAnalytics = (search: Search): boolean => search.view === "analytics"

/** The range a view opens on when the URL names none. */
export const defaultPresetOf = (search: Search): PresetValue =>
	isAnalytics(search) ? ANALYTICS_PRESET : DEFAULT_PRESET

export const retentionIntervalOf = (search: Search): RetentionInterval =>
	search.retention ?? DEFAULT_RETENTION_INTERVAL

export const lifecycleIntervalOf = (search: Search): RetentionInterval =>
	search.lifecycle ?? DEFAULT_LIFECYCLE_INTERVAL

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
export const isGrouped = (search: Search): boolean => search.groupBy === "group"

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

/** The services the analytics view is narrowed to; picks the API would refuse are dropped. */
export const serviceScope = (search: Search): ReadonlyArray<string> =>
	Arr.take(
		Arr.filter(
			search.services ?? [],
			(service) => service.length > 0 && service.length <= SERVICE_NAME_MAX_LENGTH,
		),
		USERS_PICKS_MAX,
	)

/** Whether the rail narrows the analytics view (the pin is the org's, not the page's). */
export const isScoped = (search: Search): boolean =>
	(search.namespaces ?? []).length > 0 || serviceScope(search).length > 0

/**
 * The analytics view's reads under `window`; none on the directory. The numbers follow the
 * namespaces in effect and the picked services; the rail's own counts follow the pin alone, so a
 * pick never empties the list it was made from.
 */
export const analyticsReads = (
	search: Search,
	window: TimeWindow,
	orgId: string,
	pinnedNamespace: string | null,
) => {
	if (!isAnalytics(search))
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
		retention: { ...inputs, interval: retentionIntervalOf(search) },
		lifecycle: { ...inputs, interval: lifecycleIntervalOf(search) },
	}
}

/**
 * A view's link. The view on screen links to itself as it is. The other one keeps every pick, its
 * own and this view's, so a round trip loses nothing; only the range stays behind, as each view
 * opens on its own (a week of people, a quarter of cohorts).
 */
export const viewHref = (view: "directory" | "analytics", search: Search): string => {
	const target = view === "analytics" ? "analytics" : undefined
	if (search.view === target) return searchHref(search)
	return searchHref({
		...search,
		view: target,
		startTime: undefined,
		endTime: undefined,
		timePreset: undefined,
	})
}

export const searchHref = (search: Search): string => hrefOf(AppRoute.Users({ search }))

/** The directory listing one group's users: the group view's filters, that group picked. */
export const groupUsersHref =
	(search: Search) =>
	(groupId: string): string =>
		searchHref({ ...search, groupBy: undefined, groups: [groupId] })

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
 * Clears the rail on screen: the analytics view's namespaces and services, or the directory's
 * toggles and picks. The other view's picks, the search and the time range stay.
 */
export const clearedFilters = (search: Search): Search =>
	isAnalytics(search)
		? { ...search, namespaces: undefined, services: undefined }
		: {
				...search,
				hasErrors: undefined,
				hasReplay: undefined,
				namespaces: undefined,
				groups: undefined,
			}
