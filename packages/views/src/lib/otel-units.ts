import { scaledUnit } from "@maple/ui/lib/format"
import { Number as Num, Option, Record as Rec, String as Str } from "effect"
// OTel metric units are UCUM codes (`By`, `s`, `1`, `{request}`); the chart formatter
// (`formatValueByUnit` in @maple/ui/lib/format) has its own unit vocabulary.

/** A dimensionless `1` is a ratio when the metric name says so (`system.cpu.utilization`). */
export const isRatioMetricName = (metricName: string): boolean =>
	/utiliz|ratio|percent|usage$/i.test(metricName)

// docker_stats reports these with unit `1` but as 0..100 (packages/query-engine/src/ch/queries/containers.ts).
const PERCENT_100_METRICS = new Set(["container.cpu.utilization", "container.memory.percent"])

/** How a unit reads: the value times `scale` is in the formatter's `base` unit, then `suffix`. */
interface UnitReading {
	readonly base: string
	readonly scale: number
	readonly suffix: string
}

const reading = (base: string, scale = 1, suffix = ""): UnitReading => ({ base, scale, suffix })
const bytes = (scale: number) => reading("bytes", scale)
const seconds = (scale: number) => reading("duration_s", scale)
// A prefixed one keeps its prefix (`GHz`): scaled to the base it would read "2.4B Hz".
const suffixed = (suffix: string) => reading("number", 1, suffix)

/** A count: `1`, or an annotation such as `{request}`. */
const PLAIN = reading("number")

// The UCUM codes OTel semantic conventions and the common SDKs declare. `by`, `bytes` and `KBy`
// are not UCUM, but instrumentations write them.
const UCUM_UNITS = {
	ns: reading("duration_ns"),
	us: reading("duration_us"),
	ms: reading("duration_ms"),
	s: reading("duration_s"),
	min: seconds(60),
	h: seconds(3600),
	d: seconds(86_400),
	By: bytes(1),
	by: bytes(1),
	bytes: bytes(1),
	kBy: bytes(1e3),
	KBy: bytes(1e3),
	MBy: bytes(1e6),
	GBy: bytes(1e9),
	TBy: bytes(1e12),
	PBy: bytes(1e15),
	KiBy: bytes(2 ** 10),
	MiBy: bytes(2 ** 20),
	GiBy: bytes(2 ** 30),
	TiBy: bytes(2 ** 40),
	PiBy: bytes(2 ** 50),
	bit: suffixed(" bit"),
	kbit: suffixed(" kbit"),
	Mbit: suffixed(" Mbit"),
	Gbit: suffixed(" Gbit"),
	"%": reading("percent_100"),
	Cel: suffixed("°C"),
	"[degF]": suffixed("°F"),
	K: suffixed(" K"),
	Hz: suffixed(" Hz"),
	kHz: suffixed(" kHz"),
	MHz: suffixed(" MHz"),
	GHz: suffixed(" GHz"),
	W: suffixed(" W"),
	J: suffixed(" J"),
	V: suffixed(" V"),
	A: suffixed(" A"),
	m: suffixed(" m"),
} satisfies Record<string, UnitReading>

/** The time a compound unit may be per (`By/s`, `{operation}/min`), as its suffix. */
const PER_TIME = { ms: "/ms", s: "/s", min: "/min", h: "/h", d: "/d" } satisfies Record<string, string>

const isAnnotation = (unit: string): boolean => /^\{[^{}]*\}$/u.test(unit)

const readSimple = (unit: string): Option.Option<UnitReading> =>
	unit === "1" || isAnnotation(unit) ? Option.some(PLAIN) : Rec.get<string, UnitReading>(UCUM_UNITS, unit)

const readPerTime = (unit: string): Option.Option<UnitReading> =>
	Option.flatMap(Str.lastIndexOf("/")(unit), (slash) =>
		Option.zipWith(
			readSimple(Str.slice(0, slash)(unit)),
			Rec.get<string, string>(PER_TIME, Str.slice(Num.increment(slash))(unit)),
			(numerator, per) => ({ ...numerator, suffix: `${numerator.suffix}${per}` }),
		),
	)

const ratioReading = (metricName: string): UnitReading =>
	PERCENT_100_METRICS.has(metricName)
		? reading("percent_100")
		: isRatioMetricName(metricName)
			? reading("percent")
			: PLAIN

/** A unit this table cannot read (`furlong`, `By/furlong`) is none: its values stay plain numbers. */
const readOtelUnit = (unit: string, metricName: string): Option.Option<UnitReading> => {
	const trimmed = Str.trim(unit)
	return trimmed === "1"
		? Option.some(ratioReading(metricName))
		: Option.orElse(readSimple(trimmed), () => readPerTime(trimmed))
}

const isUnscaled = (unit: UnitReading): boolean => unit.scale === 1 && unit.suffix === ""
const isPlain = (unit: UnitReading): boolean => isUnscaled(unit) && unit.base === "number"
const isCatalogued = (unit: UnitReading): boolean => isUnscaled(unit) && unit.base !== "number"

/**
 * The chart formatter's unit for an OTel unit, `undefined` for a plain number; a unit with no token
 * is a scaled one (`MiBy`: bytes times 2^20). Never `requests_per_sec`: charts divide that by the
 * bucket width, which would shrink a value already per second.
 */
export const chartUnitFromOtel = (unit: string, metricName = ""): string | undefined =>
	Option.getOrUndefined(
		Option.map(
			Option.filter(readOtelUnit(unit, metricName), (read) => !isPlain(read)),
			(read) => (isCatalogued(read) ? read.base : scaledUnit(read.base, read.scale, read.suffix)),
		),
	)

/** A saved widget's unit: one of the catalogued tokens its unit picker offers, never a scaled one. */
export const widgetUnitFromOtel = (unit: string, metricName = ""): string | undefined =>
	Option.getOrUndefined(
		Option.map(Option.filter(readOtelUnit(unit, metricName), isCatalogued), (read) => read.base),
	)
