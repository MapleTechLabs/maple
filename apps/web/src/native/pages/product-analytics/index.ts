// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { resolveWindow } from "../../../data/time-range"
import { readsOf } from "./reads"
import { DEFAULT_PRESET, ProductAnalyticsPage, ProductAnalyticsProps } from "./ProductAnalyticsPage"
import { preloadQuery } from "../../queries/define"
import { GetProductAnalyticsBreakdowns } from "../../queries/product-analytics"
import { ListProductEventNames } from "../../queries/product-analytics"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const productAnalyticsPageSpec: NativePageSpec<"ProductAnalytics", typeof ProductAnalyticsProps.Type> =
	{
		routes: ["ProductAnalytics"],
		propsSchema: ProductAnalyticsProps,
		props: (route, envelope) => ({ search: route.search, ...envelope }),
		breadcrumbs: [{ label: "Product analytics", isPageHeading: true }],
		// A link warms the rail's options and the event names, which every tab reads.
		preload: (route, envelope, nowMs) => {
			const { search } = route
			const { orgId, timeZone } = envelope.context
			const window = resolveWindow(
				{
					startTime: search.startTime,
					endTime: search.endTime,
					preset: search.timePreset ?? DEFAULT_PRESET,
					snap: true,
					timeZone,
				},
				nowMs,
			)
			const reads = readsOf(search, window, orgId)
			return [
				preloadQuery(GetProductAnalyticsBreakdowns, reads.breakdowns),
				preloadQuery(ListProductEventNames, reads.events),
			]
		},
	}

/** `/product-analytics`: product events, funnels and paths. One instance per org. */
export const page = defineNativePage("ProductAnalytics", ProductAnalyticsPage, productAnalyticsPageSpec)
