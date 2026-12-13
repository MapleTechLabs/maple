// Reload joined to the auto-refresh cadence menu. The caller owns the menu Model and what a picked
// cadence does.

/** `formatRefreshInterval`: `0` is off. */
import * as Num from "effect/Number"
export const formatRefreshInterval = (seconds: number): string =>
	seconds === 0 ? "Off" : seconds < 60 ? `${seconds}s` : `${Num.divideUnsafe(seconds, 60)}m`
