// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../kit/Layout"
import { AnalyticsPage } from "./AnalyticsPage"
import { AnalyticsProps } from "./def"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const analyticsPageSpec: NativePageSpec<"CodeReview", AnalyticsProps> = {
	routes: ["CodeReview"],
	key: () => "code-review-analytics",
	propsSchema: AnalyticsProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: breadcrumbsOf("analytics"),
}

/** `/code-review`: the Analytics tab. */
export const page = defineNativePage("CodeReviewAnalytics", AnalyticsPage, analyticsPageSpec)
