// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { facetsArgs, listArgs, volumeArgs } from "@maple/views/logs/explorer/input"
import { logsQueryOf, modeOf } from "@maple/views/logs/explorer/query"
import { ReadLogFacets, ReadLogSourceFeatures, ReadLogVolume, SearchLogs } from "@maple/views/logs/queries"
import { AsyncResult } from "effect/reactivity"
import { defineNativePage, type NativePageSpec } from "../../island"
import { type AppPreload, preloadQuery, preloadThen } from "../../queries/define"
import { ResolveLogsWindow } from "../../queries/logs-list"
import { ReadSignalPresence } from "../../queries/users"
import { DEFAULT_PRESET } from "./list-search"
import { explorerInputOf, LogsListPage, LogsListProps } from "./LogsListPage"

/** The reads the page starts once its window answered: the list, volume and facets over it. */
export const logsListReadsAt = (
	props: LogsListProps,
	window: typeof ResolveLogsWindow.success.Type,
): ReadonlyArray<AppPreload> => {
	const input = explorerInputOf(props, AsyncResult.success(window))
	const volume = volumeArgs(input)
	const facets = facetsArgs(input)
	// A patterns URL waits on the source's features before it reads the list.
	const list = modeOf(logsQueryOf(props.search)) === "patterns" ? undefined : listArgs(input)
	return [
		...(volume === undefined ? [] : [preloadQuery(ReadLogVolume, volume)]),
		...(facets === undefined ? [] : [preloadQuery(ReadLogFacets, facets)]),
		...(list === undefined ? [] : [preloadQuery(SearchLogs, list)]),
	]
}

/** The page's first reads: the window at `refreshVersion: 0`, then what it resolves. */
export const logsListPreload = (props: LogsListProps): ReadonlyArray<AppPreload> => {
	const { search, context } = props
	return [
		preloadQuery(ReadSignalPresence, { orgId: context.orgId }),
		preloadQuery(ReadLogSourceFeatures, {}),
		preloadThen(
			ResolveLogsWindow,
			{
				startTime: search.startTime,
				endTime: search.endTime,
				preset: search.timePreset ?? DEFAULT_PRESET,
				timeZone: context.timeZone,
				refreshVersion: 0,
			},
			(window) => logsListReadsAt(props, window),
		),
	]
}

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const logsListPageSpec: NativePageSpec<"Logs", LogsListProps> = {
	routes: ["Logs"],
	propsSchema: LogsListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Logs", isPageHeading: true }],
	preload: (route, envelope) => logsListPreload({ search: route.search, ...envelope }),
}

/** `/logs`: one instance per org; search changes arrive as props. */
export const page = defineNativePage("LogsList", LogsListPage, logsListPageSpec)
