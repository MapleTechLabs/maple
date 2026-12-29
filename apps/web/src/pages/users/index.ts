import { defineNativePage, type NativePageSpec } from "../../island"
import { ALL_USERS_HREF, DEFAULT_PRESET as DETAIL_DEFAULT_PRESET, detailInputs } from "./detail-search"
import {
	DEFAULT_PRESET,
	facetsInputs,
	isGrouped,
	isOverview,
	listInputs,
	OVERVIEW_PRESET,
	overviewReads,
	pageSearch,
} from "./list-search"
import { UserDetailPage, UserDetailProps } from "./UserDetailPage"
import { UsersListPage, UsersListProps } from "./UsersListPage"
import { resolveUsersWindow, usersSearch } from "./window"
import { preloadQuery } from "../../queries/define"
import { GetUsersActivity, GetUsersLifecycle, ListUsers } from "../../queries/users"
import { GetUsersFacets } from "../../queries/users"
import { GetUserOverview } from "../../queries/users"

/** The window a hovered link warms: the URL's range, snapped, in the viewer's zone. */
const preloadWindow = (
	search: Readonly<{
		startTime?: string | undefined
		endTime?: string | undefined
		timePreset?: string | undefined
	}>,
	preset: string,
	timeZone: string,
	nowMs: number,
) =>
	resolveUsersWindow(
		{
			startTime: search.startTime,
			endTime: search.endTime,
			preset: search.timePreset ?? preset,
			snap: true,
			timeZone,
		},
		nowMs,
	)

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const usersListPageSpec: NativePageSpec<"Users", typeof UsersListProps.Type> = {
	routes: ["Users"],
	propsSchema: UsersListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Users", isPageHeading: true }],
	// An overview link warms its stats and charts; a list's, the list (nothing when grouped) and the facets.
	preload: (route, envelope, nowMs) => {
		const search = pageSearch(route.search)
		const { orgId, pinnedNamespace, timeZone } = envelope.context
		if (isOverview(search)) {
			const window = preloadWindow(search, OVERVIEW_PRESET, timeZone, nowMs)
			const { activity, lifecycle } = overviewReads(search, window, orgId, pinnedNamespace)
			return [
				...(activity === undefined ? [] : [preloadQuery(GetUsersActivity, activity)]),
				...(lifecycle === undefined ? [] : [preloadQuery(GetUsersLifecycle, lifecycle)]),
			]
		}
		const window = preloadWindow(search, DEFAULT_PRESET, timeZone, nowMs)
		return [
			...(isGrouped(search)
				? []
				: [preloadQuery(ListUsers, { orgId, ...listInputs(search, window, pinnedNamespace) })]),
			preloadQuery(GetUsersFacets, { orgId, ...facetsInputs(window, pinnedNamespace) }),
		]
	},
}

/** `/users`: one instance per org; search changes arrive as props. */
export const listPage = defineNativePage("UsersList", UsersListPage, usersListPageSpec)

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const userDetailPageSpec: NativePageSpec<"UserDetail", typeof UserDetailProps.Type> = {
	routes: ["UserDetail"],
	key: (route) => route.userId,
	propsSchema: UserDetailProps,
	props: (route, envelope) => ({ userId: route.userId, search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Users", href: ALL_USERS_HREF }, { label: "Loading…" }],
	// A user link warms the overview: the profile, the activity and the issues.
	preload: (route, envelope, nowMs) => {
		const search = usersSearch(route.search)
		const { orgId, pinnedNamespace, timeZone } = envelope.context
		const window = preloadWindow(search, DETAIL_DEFAULT_PRESET, timeZone, nowMs)
		return [
			preloadQuery(GetUserOverview, {
				orgId,
				...detailInputs(route.userId, search, window, pinnedNamespace),
			}),
		]
	},
}

/** `/users/$userId`: one instance per user; the tab, namespace and window arrive as props. */
export const detailPage = defineNativePage("UserDetail", UserDetailPage, userDetailPageSpec)
