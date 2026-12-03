// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { type AppPreload, preloadQuery, preloadThen } from "../../../queries/define"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { ReadInfraPresence, ReadInfraSource } from "../../../queries/infra-overview"
import { windowArgs } from "../kit/Frame"
import {
	DEFAULT_PRESET,
	OverviewPage,
	type OverviewProps,
	OverviewProps as OverviewPropsSchema,
	sourceArgs,
} from "./OverviewPage"
import { SOURCE_IDS } from "./sources"

/** Each present source's read once the window and the presence probe answered. */
export const infraSourceReadsAt = (
	props: OverviewProps,
	window: InfraWindow,
	presence: AsyncResult.AsyncResult<ReadonlyArray<InfraSurfaceLiteral>, LoadFailure>,
): ReadonlyArray<AppPreload> => {
	const queries = { window: AsyncResult.success(window), presence }
	return Arr.flatMap(SOURCE_IDS, (source) => {
		const args = sourceArgs(source, { props, queries })
		return args === undefined ? [] : [preloadQuery(ReadInfraSource, args)]
	})
}

/** The window at `refreshVersion: 0`, its presence probe, then each source the org has. */
export const infraOverviewPreload = (props: OverviewProps): ReadonlyArray<AppPreload> => [
	preloadThen(
		ResolveInfraWindow,
		windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, 0),
		(window): ReadonlyArray<AppPreload> => [
			preloadThen(ReadInfraPresence, { orgId: props.context.orgId, ...window.window }, (present) =>
				infraSourceReadsAt(props, window, AsyncResult.success(present)),
			),
		],
	),
]

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const overviewPageSpec: NativePageSpec<"Infra", OverviewProps> = {
	routes: ["Infra"],
	// One instance per org: a window change arrives as props.
	key: () => "infra",
	propsSchema: OverviewPropsSchema,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", isPageHeading: true }],
	preload: (route, envelope) => infraOverviewPreload({ search: route.search, ...envelope }),
}

/** `/infra`: every source's health, what needs a look first. */
export const page = defineNativePage("InfraOverview", OverviewPage, overviewPageSpec)
