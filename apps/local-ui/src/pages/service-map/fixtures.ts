// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local service map on fixture data, for its tests: no server, no root, no storage. */
import type { PresenceState } from "@maple/views/data/signal-presence"
import type { NativePageProps } from "../../context"
import { testContext } from "../../testing/context"

export const STORED = { prefs: { minTrafficPct: 0, collapsedNamespaces: [] }, snapshots: [] }

export const mapProps = (search = "", tracesPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/service-map",
		search,
		tracesPresence === undefined ? {} : { presence: { traces: tracesPresence } },
	),
})
