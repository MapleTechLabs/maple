import type { GcpLogRuntime } from "@maple/primitives"
import { Array as Arr } from "effect"
import type { LogFilterDraft } from "./gcp-configure-schema"

/** A runtime's tick flipped in the draft (shared with `/lab/gcp`). */
export const runtimeToggled = (filter: LogFilterDraft, runtime: GcpLogRuntime): Partial<LogFilterDraft> => {
	const runtimes = filter.runtimes ?? []
	return {
		runtimes: runtimes.includes(runtime)
			? Arr.filter(runtimes, (entry) => entry !== runtime)
			: [...runtimes, runtime],
	}
}
