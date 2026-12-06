// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What every native Security lab shares: its states by name and the hosted product's envelope. */
import { Array as Arr, Option } from "effect"
import type { NativePageEnvelope } from "../../native/context"

/** One of a page's parity states by name; the first when the name is unknown. */
export const stateNamed = <A>(states: ReadonlyArray<readonly [string, A]>, name: string, fallback: A): A =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(states, ([state]) => state === name),
			([, value]) => value,
		),
		() => fallback,
	)

/** The lab's envelope as the baselines drew it: the session decides, in the `securityPosture` rollout. */
export const securityLabEnvelope = <E extends NativePageEnvelope>(envelope: E): E => ({
	...envelope,
	context: { ...envelope.context, requiresSession: true, hasSecurityPosture: true, hasSecurityAudit: true },
})
