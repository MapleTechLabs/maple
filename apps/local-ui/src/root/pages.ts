// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open page for a route, keyed by it so another route (or detail) mounts a new instance. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { encodeJson } from "@maple/views/data/request-key"
import type { NativePageProps } from "../native/context"
import { LocalErrorsPage } from "../native/pages/errors/LocalErrorsPage"
import { LocalLogsPage } from "../native/pages/logs/LocalLogsPage"
import { LocalMetricDetailPage } from "../native/pages/metric-detail/LocalMetricDetailPage"
import { LocalMetricsPage } from "../native/pages/metrics/LocalMetricsPage"
import { LocalQueryPage } from "../native/pages/query/LocalQueryPage"
import { LocalServiceDetailPage } from "../native/pages/service-detail/LocalServiceDetailPage"
import { LocalServiceMapPage } from "../native/pages/service-map/LocalServiceMapPage"
import { LocalServicesPage } from "../native/pages/services/LocalServicesPage"
import { LocalSessionDetailPage } from "../native/pages/session-detail/LocalSessionDetailPage"
import { LocalSessionsPage } from "../native/pages/sessions/LocalSessionsPage"
import { LocalTraceDetailPage } from "../native/pages/trace-detail/LocalTraceDetailPage"
import { LocalTracesPage } from "../native/pages/traces/LocalTracesPage"
import type { RootRequests } from "../native/requests"
import type { Resources } from "../platform/resources"
import { AppRoute } from "../route"

/** What every page needs from the mount: the sources and HTTP client, and the root's requests. */
export type PageRequirements = Resources | RootRequests

/** The page instance survives while this is unchanged; a search change arrives as new props. */
export const pageKeyOf = (route: AppRoute): string => encodeJson(route)

export const Page = <M>(
	h: Html.H<M>,
	route: AppRoute,
	props: NativePageProps,
): View.Content<M, PageRequirements> => {
	const key = pageKeyOf(route)
	return AppRoute.match(route, {
		Traces: () => LocalTracesPage(h, { key, props }),
		TraceDetail: () => LocalTraceDetailPage(h, { key, props }),
		Logs: () => LocalLogsPage(h, { key, props }),
		Metrics: () => LocalMetricsPage(h, { key, props }),
		MetricDetail: () => LocalMetricDetailPage(h, { key, props }),
		Services: () => LocalServicesPage(h, { key, props }),
		ServiceDetail: () => LocalServiceDetailPage(h, { key, props }),
		ServiceMap: () => LocalServiceMapPage(h, { key, props }),
		Errors: () => LocalErrorsPage(h, { key, props }),
		Sessions: () => LocalSessionsPage(h, { key, props }),
		SessionDetail: () => LocalSessionDetailPage(h, { key, props }),
		Query: () => LocalQueryPage(h, { key, props }),
	})
}
