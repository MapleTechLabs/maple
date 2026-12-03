// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { type AppPreload, preloadQuery, preloadThen } from "../../queries/define"
import {
	GetErrorsRanking,
	GetErrorsSummary,
	ListErrorInvestigations,
	ListErrorIssuesPage,
	ResolveErrorsWindow,
} from "../../queries/errors"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ReadSignalPresence } from "../../queries/users"
import { ErrorsHubPage, ErrorsHubProps } from "./HubPage"
import {
	ERRORS_WINDOW,
	INVESTIGATIONS_LIMIT,
	listQueryOf,
	sortOf,
	VOLUME_RANK_LIMIT,
	warehouseFiltersOf,
} from "./hub-data"

type Props = typeof ErrorsHubProps.Type

/** The reads the hub starts once its window answered: the summary, and a volume sort's ranking. */
export const errorsHubReadsAt = (
	{ search, context }: Props,
	{ window }: typeof ResolveErrorsWindow.success.Type,
): ReadonlyArray<AppPreload> => {
	const filters = warehouseFiltersOf(context.orgId, search, window)
	return [
		preloadQuery(GetErrorsSummary, filters),
		...(sortOf(search) === "volume"
			? [preloadQuery(GetErrorsRanking, { ...filters, limit: VOLUME_RANK_LIMIT })]
			: []),
	]
}

/** The hub's first reads: page one of the issues (a volume sort waits on its ranking) and the counts. */
export const errorsHubPreload = (props: Props): ReadonlyArray<AppPreload> => {
	const { search, context } = props
	const { orgId } = context
	return [
		preloadQuery(ReadSignalPresence, { orgId }),
		preloadQuery(ListErrorInvestigations, { orgId, limit: INVESTIGATIONS_LIMIT }),
		...(context.requiresSession ? [preloadQuery(ReadSessionGrants, { orgId })] : []),
		...(sortOf(search) === "volume"
			? []
			: [preloadQuery(ListErrorIssuesPage, { orgId, query: listQueryOf(search, null) })]),
		preloadThen(
			ResolveErrorsWindow,
			{ preset: ERRORS_WINDOW, timeZone: context.timeZone, refreshVersion: 0 },
			(window) => errorsHubReadsAt(props, window),
		),
	]
}

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const errorsHubPageSpec: NativePageSpec<"Errors", Props> = {
	routes: ["Errors"],
	propsSchema: ErrorsHubProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Errors", isPageHeading: true }],
	preload: (route, envelope) => errorsHubPreload({ search: route.search, ...envelope }),
}

/** `/errors`: the issues list. One instance per org; search changes arrive as props. */
export const hubPage = defineNativePage("ErrorsHub", ErrorsHubPage, errorsHubPageSpec)
