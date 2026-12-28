import { Array as Arr, String as Str } from "effect"
import { resolveWindow, type TimeWindow, type WindowRequest } from "../../data/time-range"
import { PRESET_VALUES } from "../../kit/time-range-picker"
import type { PresetValue } from "../../kit/time-controls"

// The users pages read the hourly per-user rollup, so their window starts on a UTC hour: the
// rollup's totals and the raw Traces and Logs tabs then cover the same span.

/** The window's start floored to its UTC hour (warehouse strings are `YYYY-MM-DD HH:MM:SS` UTC). */
export const hourAlignedWindow = (window: TimeWindow): TimeWindow => ({
	startTime:
		window.startTime.length === 19 ? `${Str.slice(0, 14)(window.startTime)}00:00` : window.startTime,
	endTime: window.endTime,
})

export const resolveUsersWindow = (request: WindowRequest, nowMs: number): TimeWindow =>
	hourAlignedWindow(resolveWindow(request, nowMs))

const SUB_HOUR_PRESETS: ReadonlyArray<string> = ["5m", "15m", "30m"]

/** The picker's presets an hourly read can answer; its month is `30d`, the span the overview offers too. */
export const USERS_PRESETS: ReadonlyArray<PresetValue> = Arr.map(
	Arr.filter(PRESET_VALUES, (preset) => !SUB_HOUR_PRESETS.includes(preset)),
	(preset) => (preset === "1mo" ? "30d" : preset),
)

const readPreset = (preset: string): string =>
	SUB_HOUR_PRESETS.includes(preset) ? "1h" : preset === "1mo" ? "30d" : preset

/**
 * A URL's preset as the users pages read it: in an old bookmark, a sub-hour one becomes `1h` and
 * `1mo` becomes `30d`, so the label, the picker and the window agree on every tab.
 */
export const usersSearch = <S extends Readonly<{ timePreset?: string | undefined }>>(search: S): S =>
	search.timePreset === undefined ? search : { ...search, timePreset: readPreset(search.timePreset) }
