import { Array as Arr, String as Str } from "effect"
import { AppRoute, isPublicRoute } from "../../route/index"
import type { BreadcrumbEntry } from "../breadcrumb"
import { BRAND } from "../../platform/brand"

/**
 * Signed-in routes rendered without the dashboard shell: onboarding and auth handoffs with
 * their own layouts.
 */
const isBareRoute = AppRoute.isAnyOf(["CliLogin", "McpAuthorize", "QuickStart", "SelectPlan"])

export const rendersShell = (route: AppRoute): boolean => !isPublicRoute(route) && !isBareRoute(route)

/** The trail each page passes to the shell; pages without one show their route tag. */
export const breadcrumbsOf = (route: AppRoute): ReadonlyArray<BreadcrumbEntry> =>
	AppRoute.matchOrElse<ReadonlyArray<BreadcrumbEntry>>(
		route,
		{ Home: () => [{ label: "Overview" }], NotFound: () => [{ label: "Page not found" }] },
		() => [{ label: route._tag }],
	)

const APP_NAME = BRAND.name

/** A crumb standing in for a name that has not loaded ("Loading…") names nothing yet. */
const isPendingLabel = (label: string) => Str.endsWith("…")(label)

/**
 * The tab title: the page's own name first, then its parent, so a row of narrow tabs still tells
 * them apart ("checkout-api · Services · Maple").
 */
export const documentTitleOf = (breadcrumbs: ReadonlyArray<BreadcrumbEntry>): string => {
	const names = Arr.filter(
		Arr.map(breadcrumbs, (crumb) => crumb.label),
		(label) => label !== "" && !isPendingLabel(label),
	)
	return Arr.join([...Arr.reverse(Arr.takeRight(names, 2)), APP_NAME], " · ")
}
