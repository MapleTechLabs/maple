// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resolveWindow } from "../../../data/time-range"
import { defineNativePage, type NativePageSpec } from "../../island"
import { facetsRead, firstPageRead } from "../../queries/replays-list"
import { DEFAULT_PRESET } from "./list-search"
import { ReplaysListPage, ReplaysListProps } from "./ReplaysListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const replaysListPageSpec: NativePageSpec<"Replays", ReplaysListProps> = {
	routes: ["Replays"],
	propsSchema: ReplaysListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Replays", isPageHeading: true }],
	// A link warms the first page and the facets under the URL's window, snapped.
	preload: (route, envelope, nowMs) => {
		const { search } = route
		const window = resolveWindow(
			{
				startTime: search.startTime,
				endTime: search.endTime,
				preset: search.timePreset ?? DEFAULT_PRESET,
				snap: true,
				timeZone: envelope.context.timeZone,
			},
			nowMs,
		)
		const args = { orgId: envelope.context.orgId, search, window }
		return [firstPageRead.preload(args), facetsRead.preload(args)]
	},
}

/** `/replays`: one instance per org; search changes arrive as props. */
export const listPage = defineNativePage("ReplaysList", ReplaysListPage, replaysListPageSpec)
