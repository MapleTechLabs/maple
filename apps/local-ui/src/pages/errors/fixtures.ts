// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local errors page on fixture data, for its tests: no server, no root. */
import type { PresenceState } from "@maple/views/data/signal-presence"
import type { NativePageProps } from "../../context"
import { testContext } from "../../testing/context"

export const errorsProps = (search = "", tracesPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/errors",
		search,
		tracesPresence === undefined ? {} : { presence: { traces: tracesPresence } },
	),
})
