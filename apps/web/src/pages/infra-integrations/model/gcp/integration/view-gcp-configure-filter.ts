import type { GcpLogRuntime } from "@maple/primitives"
import { GCP_LOG_RUNTIMES, gcpLogFilterChoice } from "../connector-state"
import { Array as Arr } from "effect"

export const runtimeLabels = (runtimes: ReadonlyArray<GcpLogRuntime>): string =>
	Arr.join(
		Arr.map(
			Arr.filter(GCP_LOG_RUNTIMES, ({ value }) => runtimes.includes(value)),
			({ label }) => label,
		),
		", ",
	)

/** The log filter's choice in a few words: the closed disclosure and the run summary. */
export const filterShort = (choice: ReturnType<typeof gcpLogFilterChoice>): string =>
	choice.keep
		? "Current filter"
		: choice.runtimes.length === 0
			? "Platform logs"
			: `Platform logs + ${runtimeLabels(choice.runtimes)}`
