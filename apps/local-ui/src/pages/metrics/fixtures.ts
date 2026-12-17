// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local metrics page on fixture data, for its tests: no server, no root. */
import type { PresenceState } from "@maple/views/data/signal-presence"
import type { NativePageProps } from "../../context"
import { testContext } from "../../testing/context"

export const metricsProps = (search = "", metricsPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/metrics",
		search,
		metricsPresence === undefined ? {} : { presence: { metrics: metricsPresence } },
	),
})
