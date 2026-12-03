// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { LogsListPage, LogsListProps } from "./LogsListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const logsListPageSpec: NativePageSpec<"Logs", LogsListProps> = {
	routes: ["Logs"],
	propsSchema: LogsListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Logs", isPageHeading: true }],
}

/** `/logs`: one instance per org; search changes arrive as props. */
export const page = defineNativePage("LogsList", LogsListPage, logsListPageSpec)
