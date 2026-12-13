import type { IconName } from "@maple/views/kit/icon.helpers"
import { Array as Arr, Number as Num, Option, Order, Record as Rec, Schema, String as Str } from "effect"

// Effect UI spans, read from the `maple.effect_ui.*` attributes `@maple-dev/effect-sdk/effect-ui`
// writes: a Command (always has a mode), a query fetch (always has a trigger), a slow phase, and
// the `pageload <Route>` / `navigate <Route>` span they hang under.

type Attrs = Readonly<Record<string, string>>

const PREFIX = "maple.effect_ui."
const ARG_PREFIX = `${PREFIX}arg.`

export type EffectUiSpan =
	| {
			readonly kind: "command"
			/** The message whose `update` issued it; `init` when the component's mount did. */
			readonly message: string | null
			readonly mode: string
			readonly component: string | null
			readonly path: string | null
			readonly args: ReadonlyArray<readonly [key: string, value: string]>
			/** Where the issuing message came from (`DomEvent`, `Command`, `Query`, ...) and its name (`click`). */
			readonly source: string | null
			readonly sourceName: string | null
			/** Null on SDKs that do not report how a Command ended. */
			readonly outcome: CommandOutcome | null
			readonly interruptReason: string | null
			/** How the wait for refetches ended, and the queries still not refetched then. */
			readonly wait: string | null
			readonly outstanding: ReadonlyArray<string>
			/** The last message the Command sent back. */
			readonly result: string | null
	  }
	| {
			readonly kind: "query"
			readonly trigger: string
			readonly restart: boolean
			readonly page: string | null
	  }
	| {
			readonly kind: "phase"
			readonly phase: string
			readonly durationMs: number | null
			readonly thresholdMs: number | null
			readonly component: string | null
			readonly path: string | null
			readonly message: string | null
	  }
	| {
			readonly kind: "navigation"
			readonly navigation: "pageload" | "navigate"
			readonly route: string
			readonly path: string
			readonly interrupted: boolean
			/** Page load only, in ms since navigation start: the document's response and the app's start. */
			readonly responseEndMs: number | null
			readonly appStartMs: number | null
	  }

const OUTCOMES = ["Completed", "Interrupted", "Failed"] as const
export type CommandOutcome = (typeof OUTCOMES)[number]

const decodeNames = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** An array attribute as the warehouse stores it: a JSON array (`["orders"]`), a quoted list or one name. */
export const parseNames = (value: string | null): ReadonlyArray<string> =>
	value === null
		? []
		: Option.getOrElse(decodeNames(value), () =>
				Arr.filter(
					Arr.map(Str.split(",")(Str.replaceAll(/[[\]'"]/g, "")(value)), Str.trim),
					(name) => name !== "",
				),
			)

const read = (attrs: Attrs, key: string): string | null => {
	const value = attrs[key]
	return value === undefined || Str.trim(value) === "" ? null : value
}

const readNumber = (attrs: Attrs, key: string): number | null =>
	Option.getOrNull(Option.flatMap(Option.fromNullishOr(read(attrs, key)), Num.parse))

/** `/Page/List/Row` is the `Row` component; the SDK strips instance keys before export. */
const componentOf = (path: string | null): string | null =>
	path === null ? null : Option.getOrNull(Arr.last(Arr.filter(Str.split("/")(path), (part) => part !== "")))

const NAVIGATION = /^(pageload|navigate) (.+)$/

const navigation = (spanName: string, attrs: Attrs): EffectUiSpan | null => {
	const match = NAVIGATION.exec(spanName)
	const path = read(attrs, "url.path")
	if (match === null || path === null) return null
	return {
		kind: "navigation",
		navigation: match[1] === "pageload" ? "pageload" : "navigate",
		route: match[2] ?? spanName,
		path,
		interrupted: attrs["maple.navigation.interrupted"] === "true",
		responseEndMs: readNumber(attrs, "maple.pageload.response_end_ms"),
		appStartMs: readNumber(attrs, "maple.pageload.init_ms"),
	}
}

/** What an Effect UI app's span is, from its name and attributes; null for any other span. */
export const effectUiSpan = (spanName: string, attrs: Attrs): EffectUiSpan | null => {
	const mode = read(attrs, `${PREFIX}command.mode`)
	if (mode !== null) {
		const path = read(attrs, `${PREFIX}path`)
		return {
			kind: "command",
			message: read(attrs, `${PREFIX}message`),
			mode,
			component: componentOf(path),
			path,
			args: Arr.sort(
				Arr.map(
					Arr.filter(Rec.toEntries(attrs), ([key]) => Str.startsWith(ARG_PREFIX)(key)),
					([key, value]) => [Str.slice(ARG_PREFIX.length)(key), value] as const,
				),
				Order.mapInput(Order.String, ([key]: readonly [string, string]) => key),
			),
			source: read(attrs, `${PREFIX}source`),
			sourceName: read(attrs, `${PREFIX}source_name`),
			outcome: Option.getOrNull(
				Arr.findFirst(OUTCOMES, (outcome) => outcome === attrs[`${PREFIX}command.outcome`]),
			),
			interruptReason: read(attrs, `${PREFIX}command.interrupt_reason`),
			wait: read(attrs, `${PREFIX}command.wait`),
			outstanding: parseNames(read(attrs, `${PREFIX}command.outstanding`)),
			result: read(attrs, `${PREFIX}command.result`),
		}
	}
	const trigger = read(attrs, `${PREFIX}query.trigger`)
	if (trigger !== null)
		return {
			kind: "query",
			trigger,
			restart: attrs[`${PREFIX}query.restart`] === "true",
			page: read(attrs, `${PREFIX}query.page`),
		}
	const phase = read(attrs, `${PREFIX}phase`)
	if (phase !== null) {
		const path = read(attrs, `${PREFIX}path`)
		return {
			kind: "phase",
			phase,
			durationMs: readNumber(attrs, `${PREFIX}duration_ms`),
			thresholdMs: readNumber(attrs, `${PREFIX}threshold_ms`),
			component: read(attrs, `${PREFIX}component`) ?? componentOf(path),
			path,
			message: read(attrs, `${PREFIX}message`),
		}
	}
	return navigation(spanName, attrs)
}

const QUERY_TRIGGERS = new Map([
	["watch", "First watched"],
	["get", "Read on demand"],
	["prefetch", "Prefetched"],
	["visibility", "Tab became visible"],
	["connectivity", "Back online"],
	["interval", "Interval refetch"],
	["invalidation", "Invalidated"],
	["loadMore", "Next page"],
	["reset", "Reset"],
])

/** A query trigger in words; an unknown one stays as sent. */
export const queryTriggerLabel = (trigger: string): string => QUERY_TRIGGERS.get(trigger) ?? trigger

/** `Update`, `View`, `Flush` as the phase a reader knows. */
export const phaseLabel = (phase: string): string =>
	Str.toLowerCase(phase) === "flush" ? "render flush" : Str.toLowerCase(phase)

export const formatMs = (ms: number): string => `${ms < 10 ? ms.toFixed(1) : Num.round(ms, 0)} ms`

type Command = Extract<EffectUiSpan, { kind: "command" }>

/** How a Command that did not complete ended: a word for its row and a sentence for its panel. */
export interface CommandEnding {
	readonly short: string
	readonly label: string
	readonly tone: "neutral" | "error"
}

const INTERRUPTS = new Map<string, CommandEnding>([
	["switch", { short: "superseded", label: "Superseded by a newer run", tone: "neutral" }],
	["unmount", { short: "unmounted", label: "Stopped: component unmounted", tone: "neutral" }],
	["layer", { short: "stopped", label: "Stopped: its layer closed", tone: "neutral" }],
	["self", { short: "stopped", label: "Stopped itself", tone: "neutral" }],
])
const INTERRUPTED: CommandEnding = { short: "interrupted", label: "Interrupted", tone: "neutral" }
const FAILED: CommandEnding = { short: "failed", label: "Failed", tone: "error" }

/** Null for a Command that completed, and for one whose SDK does not say. */
export const commandEnding = (command: Command): CommandEnding | null => {
	if (command.outcome === "Failed") return FAILED
	if (command.outcome !== "Interrupted") return null
	return INTERRUPTS.get(command.interruptReason ?? "") ?? INTERRUPTED
}

const WAITS = new Map([
	["settled", "Settled"],
	["nothing", "Nothing to refetch"],
	["budget", "Gave up waiting"],
	["switch", "Cut short by a newer run"],
	["interrupt", "Interrupted"],
	["closed", "Closed before it settled"],
])

/** How a Command's wait for refetches ended, in words; an unknown one stays as sent. */
export const waitLabel = (wait: string): string => WAITS.get(wait) ?? wait

/** A message source as a row shows it: its icon, its kind in words and the name to print. */
export interface SourceMark {
	readonly icon: IconName
	readonly kind: string
	readonly text: string
}

const SOURCES = new Map<string, Readonly<{ icon: IconName; kind: string }>>([
	["DomEvent", { icon: "CursorPointerIcon", kind: "DOM event" }],
	["Command", { icon: "BoltIcon", kind: "Command" }],
	["Query", { icon: "ArrowRotateClockwiseIcon", kind: "Query" }],
	["Subscription", { icon: "RadarIcon", kind: "Subscription" }],
	["Mount", { icon: "CubeIcon", kind: "Mount" }],
	["Shared", { icon: "LayersIcon", kind: "Shared state" }],
	["Emit", { icon: "ArrowUpIcon", kind: "Child event" }],
	["Failure", { icon: "CircleWarningIcon", kind: "Failure" }],
	["Send", { icon: "ArrowThroughLineRightIcon", kind: "Send" }],
	["Collected", { icon: "DownloadIcon", kind: "Collected" }],
	["Dispatch", { icon: "MediaPlayIcon", kind: "Dispatch" }],
])

const KEY_EVENTS = new Set(["input", "change", "keydown", "keyup", "keypress", "beforeinput"])

/** `click`, `orders`, `mount`: the source's own name when it has one, else its kind. */
export const sourceMark = (source: string, sourceName: string | null): SourceMark => {
	const known = SOURCES.get(source)
	const kind = known?.kind ?? source
	return {
		icon:
			source === "DomEvent" && sourceName !== null && KEY_EVENTS.has(sourceName)
				? "KeyboardIcon"
				: (known?.icon ?? "CircleIcon"),
		kind,
		text: sourceName ?? Str.toLowerCase(kind),
	}
}

/** `DOM event · click`: a source spelled out, for a tooltip or a field. */
export const sourceTitle = (mark: SourceMark): string =>
	Str.toLowerCase(mark.kind) === mark.text ? mark.kind : `${mark.kind} · ${mark.text}`

/** One message in a span's story: its tag, where it came from and when, into the span. */
export interface StoryStep {
	readonly message: string
	readonly source: string | null
	readonly sourceName: string | null
	readonly component: string | null
	readonly offsetMs: number
	readonly timestamp: string
}

type EventLike = Readonly<{
	name: string
	timestamp: string
	offsetMs: number
	attributes: Readonly<Record<string, string>>
}>

/** A span event the SDK wrote for a message; the story shows these, the Events list the rest. */
export const isStoryEvent = (event: EventLike): boolean => event.attributes[`${PREFIX}event`] === "message"

/** The messages among a span's events, in the order they happened. */
export const effectUiStory = (events: ReadonlyArray<EventLike>): ReadonlyArray<StoryStep> =>
	Arr.map(
		Arr.sort(
			Arr.filter(events, isStoryEvent),
			Order.mapInput(Order.Number, (event: EventLike) => event.offsetMs),
		),
		(event) => ({
			message: read(event.attributes, `${PREFIX}message`) ?? event.name,
			source: read(event.attributes, `${PREFIX}source`),
			sourceName: read(event.attributes, `${PREFIX}source_name`),
			component: read(event.attributes, `${PREFIX}component`),
			offsetMs: event.offsetMs,
			timestamp: event.timestamp,
		}),
	)

/** Commands and navigations carry message events; queries and slow phases do not. */
export const hasStory = (ui: EffectUiSpan | null): boolean =>
	ui !== null && (ui.kind === "command" || ui.kind === "navigation")
