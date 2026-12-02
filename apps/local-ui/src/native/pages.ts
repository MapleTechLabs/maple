// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Local's native pages, by id: the registry builds and draws them through the island. */
import { Array as Arr, type Option } from "effect"
import { defineNativePage, type NativePage } from "./island"
import { LocalLogsPage } from "./pages/logs/LocalLogsPage"
import { LocalQueryPage } from "./pages/query/LocalQueryPage"
import { LocalSessionsPage } from "./pages/sessions/LocalSessionsPage"
import { LocalSessionDetailPage } from "./pages/session-detail/LocalSessionDetailPage"
import { LocalErrorsPage } from "./pages/errors/LocalErrorsPage"
import { LocalMetricsPage } from "./pages/metrics/LocalMetricsPage"
import { LocalMetricDetailPage } from "./pages/metric-detail/LocalMetricDetailPage"
import { LocalServicesPage } from "./pages/services/LocalServicesPage"
import { LocalServiceDetailPage } from "./pages/service-detail/LocalServiceDetailPage"
import { LocalTracesPage } from "./pages/traces/LocalTracesPage"
import { LocalTraceDetailPage } from "./pages/trace-detail/LocalTraceDetailPage"
import { LocalServiceMapPage } from "./pages/service-map/LocalServiceMapPage"

export const NativeLogsPage = defineNativePage("logs", LocalLogsPage)
export const NativeQueryPage = defineNativePage("query", LocalQueryPage)
export const NativeSessionsPage = defineNativePage("sessions", LocalSessionsPage)
export const NativeSessionDetailPage = defineNativePage("session-detail", LocalSessionDetailPage)
export const NativeErrorsPage = defineNativePage("errors", LocalErrorsPage)
export const NativeMetricsPage = defineNativePage("metrics", LocalMetricsPage)
export const NativeMetricDetailPage = defineNativePage("metric-detail", LocalMetricDetailPage)
export const NativeServicesPage = defineNativePage("services", LocalServicesPage)
export const NativeServiceDetailPage = defineNativePage("service-detail", LocalServiceDetailPage)
export const NativeTracesPage = defineNativePage("traces", LocalTracesPage)
export const NativeTraceDetailPage = defineNativePage("trace-detail", LocalTraceDetailPage)
export const NativeServiceMapPage = defineNativePage("service-map", LocalServiceMapPage)

const NATIVE_PAGES: ReadonlyArray<NativePage> = [
	NativeLogsPage,
	NativeQueryPage,
	NativeSessionsPage,
	NativeSessionDetailPage,
	NativeErrorsPage,
	NativeMetricsPage,
	NativeMetricDetailPage,
	NativeServicesPage,
	NativeServiceDetailPage,
	NativeTracesPage,
	NativeTraceDetailPage,
	NativeServiceMapPage,
]

/** The native page registered under `id`. */
export const nativePageOf = (id: string): Option.Option<NativePage> =>
	Arr.findFirst(NATIVE_PAGES, (page) => page.id === id)
