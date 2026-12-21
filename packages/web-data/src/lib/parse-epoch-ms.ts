import { DateTime, Option } from "effect"

/** Parse an ISO-8601 or warehouse timestamp string to UTC epoch milliseconds, or `Number.NaN`. */
export const parseEpochMs = (value: string): number =>
	Option.match(DateTime.make(value), {
		onNone: () => Number.NaN,
		onSome: (dt) => dt.epochMilliseconds,
	})
