import { relativeRangeSeconds } from "@maple/query-client/datetime"
import { isDialogOpen, isEditableTarget, pressedKey } from "@maple/ui/lib/keyboard"
import { Number as Num, Option, type Stream, Array as Arr, String as Str } from "effect"
import { eventsFilterMap } from "@maple/views/lib/dom-events"
import { LONG_RANGE_PRESET_VALUES, PRESET_VALUES } from "./time-controls"

/** The URL time fields a picked range writes. */
export type TimeSearchPatch = Readonly<{
	startTime: string | undefined
	endTime: string | undefined
	timePreset: string | undefined
}>

export { LONG_RANGE_PRESET_VALUES, PRESET_VALUES }

/** The window a shorthand resolves to: minutes and hours roll, days and weeks count calendar days,
 * months count calendar months. Null for "today" and non-shorthand. */
const windowIdentity = (shorthand: string): string | null => {
	const matched = Str.match(/^(\d+)(mo|m|h|d|w)$/)(Str.toLowerCase(Str.trim(shorthand)))
	if (Option.isNone(matched)) return null
	const match = matched.value
	const amount = Number.parseInt(match[1] ?? "0", 10)
	const unit = match[2]
	if (unit === "m" || unit === "h") return `rolling:${unit === "h" ? Num.multiply(amount, 60) : amount}`
	if (unit === "d" || unit === "w") return `days:${unit === "w" ? Num.multiply(amount, 7) : amount}`
	return `months:${amount}`
}

/** A preset row is active for its own value or one naming the same window ("7d" marks "1w"). */
export const isActivePreset = (selected: string | undefined, value: string): boolean => {
	if (selected === undefined) return false
	if (selected === value) return true
	const identity = windowIdentity(selected)
	return identity !== null && identity === windowIdentity(value)
}

// Shortest to longest; "today" is calendar-anchored, so it sits last.
const QUICK_SELECT = ["3h", "12h", "4d", "10d", "2w", "6w", "2mo", "today"]

/** The quick-select ranges a page offers: none shorter than its minimum. "today" is a whole day. */
export const quickSelectOf = (inputs: Pick<ViewInputs, "minRangeSeconds">): ReadonlyArray<string> => {
	const minimum = inputs.minRangeSeconds
	if (minimum === undefined) return QUICK_SELECT
	return Arr.filter(QUICK_SELECT, (value) => {
		const seconds = relativeRangeSeconds(value)
		return seconds === null || seconds >= minimum
	})
}

export type ViewInputs = Readonly<{
	label: string
	selectedPreset: string | undefined
	presets: ReadonlyArray<string>
	/** The effective timezone for the footer (default UTC). */
	timeZone?: string | undefined
	/** Only the page-level picker answers "D" and titles itself with it (default false). */
	hasHotkey?: boolean | undefined
	/** The window the custom tab opens on (`startTime`/`endTime` props). */
	startTime?: string | undefined
	endTime?: string | undefined
	/** A wider pick is refused with a toast. */
	maxRangeSeconds?: number | undefined
	/** Quick-select ranges shorter than this are not offered: a page that reads whole days. */
	minRangeSeconds?: number | undefined
}>

/** Marks the page-level picker's trigger, the one "D" opens. */
const HOTKEY_ATTRIBUTE = "time-range-hotkey"

type KeyPress = Readonly<{
	key?: string | undefined
	metaKey: boolean
	ctrlKey: boolean
	altKey: boolean
	shiftKey: boolean
}>

/** The `time.open` combo: a bare "D" (either case), no modifier held. */
export const isOpenKey = (event: KeyPress): boolean =>
	Str.toLowerCase(pressedKey(event)) === "d" &&
	!event.metaKey &&
	!event.ctrlKey &&
	!event.altKey &&
	!event.shiftKey

/**
 * "D" outside fields and dialogs, unmodified, presses the page-level trigger while its popover is
 * closed. Emits nothing itself.
 */
export const openOnHotkey = <A>(): Stream.Stream<A> =>
	eventsFilterMap({
		target: () => document,
		type: "keydown",
		filterMapEvent: (event): Option.Option<A> => {
			if (!isOpenKey(event) || isEditableTarget(event.target) || isDialogOpen()) return Option.none()
			const trigger = document.querySelector(`[data-${HOTKEY_ATTRIBUTE}]`)
			if (!(trigger instanceof HTMLElement)) return Option.none()
			event.preventDefault()
			if (trigger.getAttribute("aria-expanded") !== "true") trigger.click()
			return Option.none()
		},
	})
