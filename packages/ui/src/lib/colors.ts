import { Number as Num, DateTime, Array as Arr, Option, String as Str } from "effect"
import { codeUnitAt } from "@maple/strings"

/** Neutral color for the aggregated "Other" bucket of a chart. */
export const OTHER_COLOR = "var(--muted-foreground)"

/** The element at `index` modulo the list length, wrapping negatives. */
const cyclic = <A>(items: Arr.NonEmptyReadonlyArray<A>, index: number): A =>
	items[Num.remainder(Num.sum(Num.remainder(index, items.length), items.length), items.length)] ??
	Arr.headNonEmpty(items)

function hashString(str: string): number {
	let hash = 0
	for (let i = 0; i < str.length; i = Num.increment(i)) {
		hash = Num.sum(codeUnitAt(str, i), Num.subtract(hash << 5, hash))
	}
	return Math.abs(hash)
}

/**
 * Base hues for services - warm to cool spectrum
 * Using OKLCH for perceptually uniform colors
 */
const SERVICE_HUES: Arr.NonEmptyReadonlyArray<number> = [
	250, // Blue
	185, // Teal
	155, // Green
	130, // Lime
	90, // Yellow
	60, // Amber
	45, // Orange
	25, // Red
	0, // Rose
	340, // Pink
	320, // Magenta
	290, // Purple
	270, // Violet
	260, // Indigo
	210, // Cyan
	230, // Slate
]

/**
 * Extract class name from span name pattern "Class.FunctionName" or "Class::FunctionName"
 */
export function extractClassName(spanName: string): string | null {
	return Option.getOrNull(
		Option.map(
			Option.orElse(Str.match(/^(.+?)\.[\w]+$/)(spanName), () => Str.match(/^(.+?)::[\w]+$/)(spanName)),
			(match) => match[1] ?? null,
		),
	)
}

/**
 * Get the hue for a service, derived purely from a hash of its name so a
 * service keeps the same hue everywhere in the product (lists, timelines,
 * service map) regardless of which other services are on screen.
 */
export function getServiceHueFromName(serviceName: string): number {
	return cyclic(SERVICE_HUES, hashString(serviceName))
}

/**
 * Lightness/chroma tiers layered on top of the 16 hues. A second hash
 * dimension picks the tier, tripling the palette to 48 slots so services
 * that land on neighboring hues (teal/cyan, blue/violet, …) still separate
 * by depth. All tiers stay mid-lightness so they read on both themes: below ~0.55 a hue
 * turns muddy on the dark canvas, and chroma under ~0.13 reads washed out.
 */
const SERVICE_COLOR_TIERS: Arr.NonEmptyReadonlyArray<{ readonly l: number; readonly c: number }> = [
	{ l: 0.57, c: 0.17 },
	{ l: 0.64, c: 0.16 },
	{ l: 0.7, c: 0.14 },
]

/** Yellow through lime go olive at mid lightness, so they sit lighter; capped so service
 * names drawn in these colours still read on a white background. */
const tierLightness = (l: number, hue: number): number =>
	hue >= 70 && hue <= 140 ? Num.ReducerMin.combine(Num.sum(l, 0.08), 0.74) : l

/** Number of distinct hue buckets in the identity palette (each hue has multiple lightness tiers). */
export const IDENTITY_HUE_COUNT = SERVICE_HUES.length

/**
 * The identity palette flattened to a single index space: `tier * 16 + hue`.
 * Chart series resolution needs slot-addressable access so it can detect (and
 * deterministically step past) two names that hash to the same color.
 */
export const IDENTITY_SLOT_COUNT = Num.multiply(SERVICE_HUES.length, SERVICE_COLOR_TIERS.length)

/** The slot a name naturally hashes to — the same hue/tier pair as {@link getServiceColor}. */
export function getIdentitySlot(name: string): number {
	const hash = hashString(name)
	const hueIndex = Num.remainder(hash, SERVICE_HUES.length)
	const tierIndex = Num.remainder(
		Math.floor(Num.divideUnsafe(hash, SERVICE_HUES.length)),
		SERVICE_COLOR_TIERS.length,
	)
	return Num.sum(Num.multiply(tierIndex, SERVICE_HUES.length), hueIndex)
}

/** The color occupying a given identity slot. Wraps, so any integer is valid. */
export function getIdentityColorBySlot(slot: number): string {
	const index = Num.remainder(
		Num.sum(Num.remainder(Math.floor(slot), IDENTITY_SLOT_COUNT), IDENTITY_SLOT_COUNT),
		IDENTITY_SLOT_COUNT,
	)
	return `var(--identity-${index})`
}

/** Maximum sRGB chroma per `(tierIndex, hue)` for out-of-sRGB slots so CSS and canvas stay in gamut. */
const IDENTITY_SRGB_CHROMA = new Map<string, number>([
	["0:250", 0.161],
	["0:185", 0.1],
	["0:155", 0.14],
	["0:90", 0.132],
	["0:60", 0.133],
	["0:45", 0.162],
	["0:210", 0.098],
	["0:230", 0.113],
	["1:185", 0.112],
	["1:155", 0.158],
	["1:90", 0.147],
	["1:60", 0.15],
	["1:210", 0.11],
	["1:230", 0.127],
	["2:185", 0.123],
	["2:210", 0.121],
	["2:230", 0.139],
])

/** Max sRGB chroma at `L = 0.45..0.51` for each service hue so flamegraph bars never clip sRGB. */
const SPAN_SRGB_CHROMA = new Map<number, number>([
	[250, 0.12],
	[185, 0.075],
	[155, 0.105],
	[130, 0.11],
	[90, 0.09],
	[60, 0.1],
	[45, 0.125],
	[25, 0.16],
	[0, 0.15],
	[340, 0.145],
	[320, 0.16],
	[290, 0.16],
	[270, 0.16],
	[260, 0.14],
	[210, 0.075],
	[230, 0.085],
])

// Canvas needs a literal until the theme mount resolves the CSS variables.
function identityFallback(index: number): string {
	const tierIndex = Math.floor(Num.divideUnsafe(index, SERVICE_HUES.length))
	const tier = cyclic(SERVICE_COLOR_TIERS, tierIndex)
	const hue = cyclic(SERVICE_HUES, index)
	const chroma = IDENTITY_SRGB_CHROMA.get(`${tierIndex}:${hue}`) ?? tier.c
	return `oklch(${Number(tierLightness(tier.l, hue).toFixed(2))} ${chroma} ${hue})`
}

/**
 * The canonical color for a service, deterministic from its name alone.
 * Hue and lightness tier both derive from the name hash.
 */
export function getServiceColor(serviceName: string): string {
	return getIdentityColorBySlot(getIdentitySlot(serviceName))
}

/**
 * A service's name as text. The fill is near 3:1 as type on white, so the ink mixes it into
 * `--foreground`: at least 4.5:1 on a card and its washes in both themes. Marks keep the fill.
 */
export function getServiceInk(serviceName: string): string {
	return `color-mix(in oklab, ${getServiceColor(serviceName)} 60%, var(--foreground))`
}

/**
 * Get a color style for a span based on its service and class name.
 * - Each service gets a distinct base hue
 * - Each class within a service gets a lightness/saturation variation
 * - Returns inline style object with background color and appropriate text color
 */
export function getSpanColorStyle(
	spanName: string,
	serviceName: string,
): { readonly backgroundColor: string; readonly color: string } {
	const baseHue = getServiceHueFromName(serviceName)

	const className = extractClassName(spanName)

	let lightness = 0.49
	let chroma = 0.14

	if (className) {
		const classHash = hashString(className)
		lightness = Num.sum(0.45, Num.divideUnsafe(Num.remainder(classHash, 7), 100))
		chroma = Num.sum(0.11, Num.divideUnsafe(Num.remainder(classHash, 6), 100))
	}

	const maxChroma = SPAN_SRGB_CHROMA.get(baseHue) ?? chroma
	const clampedChroma = Num.ReducerMin.combine(chroma, maxChroma)
	const bgColor = `oklch(${Number(lightness.toFixed(2))} ${Number(clampedChroma.toFixed(3))} ${baseHue})`

	// Every hue at L <= 0.51 clears >= 5.4:1 against white (WCAG AA 4.5:1) and stays in sRGB.
	const textColor = "oklch(1 0 0)"

	return {
		backgroundColor: bgColor,
		color: textColor,
	}
}

/**
 * Resolve a hue for a string value, used to color trace timeline bars by
 * an arbitrary attribute. Returns null for empty/missing values so callers
 * can render a neutral fallback. Shares hues with getServiceColor.
 */
export function getValueHue(value: string | undefined | null): number | null {
	if (value == null || value === "") return null
	return cyclic(SERVICE_HUES, hashString(value))
}

/**
 * Calculate self-time for a span (duration minus overlapping children time)
 */
export function calculateSelfTime(
	span: { startTime: string; durationMs: number; clockSkewMs?: number },
	children: Array<{ startTime: string; durationMs: number; clockSkewMs?: number }>,
): number {
	if (children.length === 0) return span.durationMs

	const spanStartMs = Num.sum(
		Option.getOrUndefined(DateTime.make(span.startTime))?.epochMilliseconds ?? Number.NaN,
		span.clockSkewMs ?? 0,
	)
	const spanEndMs = Num.sum(spanStartMs, span.durationMs)

	// Calculate total time covered by children (accounting for overlaps)
	const childIntervals = Arr.filter(
		Arr.map(children, (child) => {
			const childStartMs = Num.sum(
				Option.getOrUndefined(DateTime.make(child.startTime))?.epochMilliseconds ?? Number.NaN,
				child.clockSkewMs ?? 0,
			)
			const childEndMs = Num.sum(childStartMs, child.durationMs)
			return {
				start: Num.ReducerMax.combine(childStartMs, spanStartMs),
				end: Num.ReducerMin.combine(childEndMs, spanEndMs),
			}
		}),
		(i) => i.end > i.start,
	)

	if (childIntervals.length === 0) return span.durationMs

	childIntervals.sort((a, b) => Num.subtract(a.start, b.start))
	const merged: Array<{ start: number; end: number }> = []

	for (const interval of childIntervals) {
		const last = merged.at(-1)
		if (last === undefined || last.end < interval.start) {
			merged.push({ ...interval })
		} else {
			last.end = Num.ReducerMax.combine(last.end, interval.end)
		}
	}

	const childrenTime = Arr.reduce(merged, 0, (sum, i) => Num.sum(sum, Num.subtract(i.end, i.start)))
	return Num.ReducerMax.combine(0, Num.subtract(span.durationMs, childrenTime))
}

/** Last-resort colour for a token that is neither on the document nor in {@link TOKEN_FALLBACK}. */
export const DEFAULT_TOKEN_FALLBACK = "#ed9235"

/**
 * The one hex fallback per design token, used where a token cannot be read off
 * the document (SSR, tests, a canvas painted before styles load), from the dark theme. Callers name
 * the token only; nothing else should carry its own `["--token", "#hex"]` pair.
 */
export const TOKEN_FALLBACK: Readonly<Record<string, string>> = {
	"--background": "#151311",
	"--card": "#1a1816",
	"--foreground": "#f2f0ec",
	"--border": "#262421",
	"--muted-foreground": "#a29e98",
	"--primary": "#ed9235",
	"--destructive": "#e85d4b",
	"--destructive-solid": "#c83b32",
	"--chart-1": "#ed9235",
	"--chart-2": "#4a9eff",
	"--chart-3": "#49a866",
	"--chart-4": "#04a598",
	"--chart-5": "#b589d6",
	"--chart-p99": "#e85d4b",
	"--chart-p95": "#ed9235",
	"--chart-p50": "#4a9eff",
	"--chart-error": "#ef2e43",
	"--chart-throughput": "#9887e8",
	"--chart-apdex": "#49a866",
	"--chart-tok-cache-read": "#3bbd9f",
	"--severity-trace": "#8a7f72",
	"--severity-debug": "#4a9eff",
	"--severity-info": "#49a866",
	"--severity-warn": "#ebb432",
	"--severity-error": "#e85d4b",
	"--severity-fatal": "#c43d2e",
	"--info": "#4a9eff",
	"--success": "#49a866",
	"--warning": "#ebb432",
} satisfies Record<string, string>

/**
 * The literal colour fallback for `--token`, `var(--token)` or Tailwind's `--color-token` alias;
 * {@link DEFAULT_TOKEN_FALLBACK} when unmapped.
 */
export function tokenFallback(token: string): string {
	const inner =
		Str.startsWith("var(")(token) && Str.endsWith(")")(token) ? Str.trim(Str.slice(4, -1)(token)) : token
	const name = Str.startsWith("--color-")(inner) ? `--${Str.slice("--color-".length)(inner)}` : inner
	const identity = /^--identity-(\d+)$/.exec(name)
	if (identity !== null && Number(identity[1]) < IDENTITY_SLOT_COUNT)
		return identityFallback(Number(identity[1]))
	return TOKEN_FALLBACK[name] ?? DEFAULT_TOKEN_FALLBACK
}
