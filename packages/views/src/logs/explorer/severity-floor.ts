import { Array as Arr, Option, Record as Rec, String as Str } from "effect"

// A severity floor ("WARN and above") compares the OTel severity number: each level owns four
// numbers and starts at the one below. A log that carries only a severity text has number 0 and is
// under every floor.

/** The lowest severity number of each level, least severe first. */
const SEVERITY_LEVELS = [
	{ level: "TRACE", floor: 1 },
	{ level: "DEBUG", floor: 5 },
	{ level: "INFO", floor: 9 },
	{ level: "WARN", floor: 13 },
	{ level: "ERROR", floor: 17 },
	{ level: "FATAL", floor: 21 },
] as const

/** The floor a link from an error uses: ERROR and above. */
export const ERROR_SEVERITY_FLOOR = 17

/** Spellings that name a level by another word. */
const LEVEL_ALIASES = { WARNING: "WARN", CRITICAL: "FATAL" } satisfies Record<string, string>

/** The floors the rail offers. TRACE is left out: it keeps every numbered log. */
export const SEVERITY_FLOOR_OPTIONS = Arr.filter(SEVERITY_LEVELS, (entry) => entry.level !== "TRACE")

const MAX_SEVERITY_NUMBER = 24
const NUMBERS_PER_LEVEL = 4

const levelFloor = (text: string): Option.Option<number> => {
	const upper = Str.toUpperCase(Str.trim(text))
	const level = Option.getOrElse(Rec.get<string, string>(LEVEL_ALIASES, upper), () => upper)
	return Option.map(
		Arr.findFirst(SEVERITY_LEVELS, (entry) => entry.level === level),
		(entry) => entry.floor,
	)
}

const isSeverityNumber = (value: number): boolean =>
	Number.isInteger(value) && value >= 1 && value <= MAX_SEVERITY_NUMBER

/** A URL's floor when it is a severity number (1 to 24); anything else is no floor. */
export const validSeverityFloor = (value: number | undefined): Option.Option<number> =>
	Option.filter(Option.fromNullishOr(value), isSeverityNumber)

const numberFloor = (text: string): Option.Option<number> =>
	Option.filter(
		/^\d{1,2}$/.test(Str.trim(text)) ? Option.some(Number(Str.trim(text))) : Option.none(),
		isSeverityNumber,
	)

/**
 * The floor a clause value names: a level (`WARN`, any case, `WARNING` too) or a severity number.
 * `isStrict` is `>`: the next level up for a name, the next number for a number.
 */
export const severityFloorOf = (text: string, isStrict: boolean): Option.Option<number> =>
	Option.filter(
		Option.orElse(
			Option.map(levelFloor(text), (floor) => (isStrict ? floor + NUMBERS_PER_LEVEL : floor)),
			() => Option.map(numberFloor(text), (floor) => (isStrict ? floor + 1 : floor)),
		),
		// Nothing is above FATAL: a strict floor past the last number is not a floor.
		isSeverityNumber,
	)

/** A floor as its level when it starts one (`13` is `WARN`), otherwise the number itself. */
export const severityFloorLabel = (floor: number): string =>
	Option.match(
		Arr.findFirst(SEVERITY_LEVELS, (entry) => entry.floor === floor),
		{ onNone: () => String(floor), onSome: (entry) => entry.level },
	)
