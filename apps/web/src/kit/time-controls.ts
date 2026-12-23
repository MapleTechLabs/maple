import { Array as Arr } from "effect"

// The time range header controls: the picker trigger, the reset for a custom range, and Reload.

/** The picker's preset rail; a page default must be one so the open picker marks it. "24h" is
 * rolling; "1d" would be today since midnight (relative ranges count calendar days). */
export const PRESET_VALUES = ["5m", "15m", "30m", "1h", "6h", "12h", "24h", "3d", "1w", "2w", "1mo"] as const

export const LONG_RANGE_PRESET_VALUES = [...PRESET_VALUES, "3mo", "6mo", "12mo"] as const

/** The rail of a page whose data is one value per whole day (cost): nothing shorter than a week. */
export const DAY_RANGE_PRESET_VALUES = ["1w", "2w", "30d", "3mo", "6mo", "12mo"] as const

export type PresetValue = (typeof LONG_RANGE_PRESET_VALUES)[number] | (typeof DAY_RANGE_PRESET_VALUES)[number]

export const isPresetValue = (value: string): value is PresetValue =>
	Arr.some(LONG_RANGE_PRESET_VALUES, (preset) => preset === value)

export type TimeSearch = Readonly<{
	startTime?: string | undefined
	endTime?: string | undefined
	timePreset?: string | undefined
}>

/** The URL's own preset, else the default unless it pins an absolute range. */
export const searchPreset = (search: TimeSearch, defaultPreset: PresetValue): string | undefined =>
	search.timePreset ?? (search.startTime !== undefined ? undefined : defaultPreset)

// The preset an empty page offers to widen to.
export const WIDEN_TIME_PRESET = "7d"

/** The URL's time fields once widened. */
export const WIDEN_PATCH = { startTime: undefined, endTime: undefined, timePreset: WIDEN_TIME_PRESET }

const WIDE_TIME_PRESETS = new Set([
	"7d",
	"1w",
	"10d",
	"14d",
	"2w",
	"30d",
	"6w",
	"1mo",
	"2mo",
	"3mo",
	"6mo",
	"12mo",
])

/** Widening only helps from a short relative preset. */
export const canWidenTimeRange = (search: TimeSearch, defaultPreset: string): boolean =>
	search.startTime === undefined && !WIDE_TIME_PRESETS.has(search.timePreset ?? defaultPreset)
