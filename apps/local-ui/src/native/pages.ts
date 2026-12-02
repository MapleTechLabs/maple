// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Local's native pages, by id: the registry builds and draws them through the island. */
import { Array as Arr, type Option } from "effect"
import { defineNativePage, type NativePage } from "./island"
import { LocalLogsPage } from "./pages/logs/LocalLogsPage"
import { LocalQueryPage } from "./pages/query/LocalQueryPage"
import { LocalSessionsPage } from "./pages/sessions/LocalSessionsPage"

export const NativeLogsPage = defineNativePage("logs", LocalLogsPage)
export const NativeQueryPage = defineNativePage("query", LocalQueryPage)
export const NativeSessionsPage = defineNativePage("sessions", LocalSessionsPage)

const NATIVE_PAGES: ReadonlyArray<NativePage> = [NativeLogsPage, NativeQueryPage, NativeSessionsPage]

/** The native page registered under `id`. */
export const nativePageOf = (id: string): Option.Option<NativePage> =>
	Arr.findFirst(NATIVE_PAGES, (page) => page.id === id)
