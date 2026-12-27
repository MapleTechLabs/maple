import { DateTime, Context, Random, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { Side } from "./overlay/position"
import { ICON_TREES, type IconName } from "./icons.generated"
import { TONE_SOFT, type Tone } from "@maple/ui/lib/tone"

const liveRandom = Context.get(Context.empty(), Random.Random)

// Framework-free state, ids and helpers the Effect UI kit reads.

/**
 * The app's one tooltip: any element carrying `tooltipTrigger` opens it, through events delegated
 * on `document`, so stateless kit helpers get Base UI's tooltip without a Model of their own.
 */

export const CONTENT_ATTRIBUTE = "data-tooltip"
const LAYOUT_ATTRIBUTE = "data-tooltip-layout"
const TITLE_ATTRIBUTE = "data-tooltip-title"
const ICON_ATTRIBUTE = "data-tooltip-icon"
const TONE_ATTRIBUTE = "data-tooltip-tone"
const SIDE_ATTRIBUTE = "data-tooltip-side"
const OVERFLOW_ATTRIBUTE = "data-tooltip-overflow"
const ROWS_ATTRIBUTE = "data-tooltip-rows"
const FOOTER_ATTRIBUTE = "data-tooltip-footer"
const GROUP_ATTRIBUTE = "data-tooltip-group"
const INSTANT_ATTRIBUTE = "data-tooltip-instant"
const ZONE_ATTRIBUTE = "data-tooltip-zone"
const NOW_ATTRIBUTE = "data-tooltip-now"
const PERSON_ATTRIBUTE = "data-tooltip-person"
const PERSON_IMAGE_ATTRIBUTE = "data-tooltip-person-image"
const PERSON_DETAIL_ATTRIBUTE = "data-tooltip-person-detail"
/** A row that opens its value's tooltip wherever it is hovered (`tooltipScope`). */
export const SCOPE_ATTRIBUTE = "data-tooltip-scope"
/** A link stretched over its row, which hides the row's own triggers from the pointer. */
export const ROW_LINK_ATTRIBUTE = "data-row-link"
const ID_PREFIX = "maple-tooltip-trigger-"

export type TriggerOptions = Readonly<{
	/** `Tooltip.view`'s `layout`. */
	layout?: "icon-button"
	/** `<TooltipPopup side>`; above the trigger by default. */
	side?: Side
	/** Opens only while the trigger's text is cut off (`TruncatedText tooltip="overflow"`). */
	isOverflowOnly?: boolean
	/** A bold first line; the content becomes its muted description, wrapped at a reading width. */
	title?: string
	/** With `title`: a tinted tile beside it, in `tone` (the shared status colours, neutral by default). */
	icon?: IconName
	tone?: Tone
	/** With `title`: label and value rows in place of the description, each led by a dot in its tone. */
	rows?: ReadonlyArray<TooltipRow>
	/** With `title`: a quiet last line under a rule, such as what a click does. */
	footer?: string
	/**
	 * Triggers packed side by side (a calendar's days): leaving one waits a moment before closing,
	 * so moving onto the next across the gap hands it the open tooltip instead of closing and reopening.
	 */
	isGrouped?: boolean
}>

/** One row of a titled tooltip: the label, its value right-aligned, a dot in `tone` before them. */
export type TooltipRow = Readonly<{ label: string; value: string; tone?: Tone }>

export const Row = Schema.Struct({
	label: Schema.String,
	value: Schema.String,
	tone: Schema.optionalKey(Schema.String),
})
const RowsJson = Schema.fromJsonString(Schema.Array(Row))
const decodeRows = Schema.decodeUnknownOption(RowsJson)
/** The rows as `data-tooltip-rows` carries them. */
export const encodeTooltipRows = Schema.encodeSync(RowsJson)

/** A `timestampTrigger`'s instant, zone and the page clock its text read (else the hover's). */
const Instant = Schema.Struct({ epochMs: Schema.Number, timeZone: Schema.String, nowMs: Schema.Number })

/** A `personTrigger`'s person, drawn as the person card. */
const Person = Schema.Struct({
	name: Schema.String,
	imageUrl: Schema.optionalKey(Schema.String),
	detail: Schema.optionalKey(Schema.String),
})
type Person = { -readonly [K in keyof typeof Person.Type]: (typeof Person.Type)[K] }

export const Shown = Schema.Struct({
	text: Schema.String,
	title: Schema.optionalKey(Schema.String),
	icon: Schema.optionalKey(Schema.String),
	tone: Schema.optionalKey(Schema.String),
	rows: Schema.optionalKey(Schema.Array(Row)),
	footer: Schema.optionalKey(Schema.String),
	isGrouped: Schema.optionalKey(Schema.Boolean),
	isIconButton: Schema.Boolean,
	side: Side,
	instant: Schema.optionalKey(Instant),
	person: Schema.optionalKey(Person),
})
export type Shown = typeof Shown.Type

/** The trigger an event lands in, carrying its own text. */
export const closestTrigger = (target: EventTarget | null): Option.Option<HTMLElement> => {
	if (!(target instanceof Element)) return Option.none()
	const trigger = target.closest(`[${CONTENT_ATTRIBUTE}]`)
	return trigger instanceof HTMLElement && trigger.getAttribute(CONTENT_ATTRIBUTE) !== ""
		? Option.some(trigger)
		: Option.none()
}

/** The only trigger in the scope around `target`; none when the scope holds several. */
const scopeTrigger = (target: EventTarget | null): Option.Option<HTMLElement> => {
	const scope = target instanceof Element ? target.closest(`[${SCOPE_ATTRIBUTE}]`) : null
	const triggers = scope === null ? [] : [...scope.querySelectorAll(`[${CONTENT_ATTRIBUTE}]`)]
	const [only] = triggers
	return triggers.length === 1 ? closestTrigger(only ?? null) : Option.none()
}

/** The trigger a pointer is on: the one under it, else the only one of the row it is in. */
export const hoveredTrigger = (target: EventTarget | null): Option.Option<HTMLElement> =>
	Option.orElse(closestTrigger(target), () => scopeTrigger(target))

/** On a stretched row link that has no trigger of its own under the pointer. */
export const isOnRowLink = (target: EventTarget | null): boolean =>
	target instanceof Element &&
	target.closest(`[${ROW_LINK_ATTRIBUTE}]`) !== null &&
	Option.isNone(hoveredTrigger(target))

/** The trigger a row link covers at the pointer. */
export const coveredTrigger = (event: MouseEvent): Option.Option<HTMLElement> =>
	isOnRowLink(event.target)
		? Option.firstSomeOf(
				Arr.map(document.elementsFromPoint(event.clientX, event.clientY), closestTrigger),
			)
		: Option.none()

/** May open now: an overflow-only trigger only while its text is cut off. */
export const isOpenable = (trigger: HTMLElement): boolean =>
	!trigger.hasAttribute(OVERFLOW_ATTRIBUTE) || trigger.scrollWidth > trigger.clientWidth

/** The trigger's id to anchor to, assigned once when the view gave it none. */
const anchorIdOf = (trigger: HTMLElement): string => {
	if (trigger.id === "")
		// @effect-diagnostics-next-line globalRandom:off -- a DOM id suffix, not a seeded value
		trigger.id = `${ID_PREFIX}${DateTime.nowUnsafe().epochMilliseconds.toString(36)}-${Str.slice(2)(liveRandom.nextDoubleUnsafe().toString(36))}`
	return trigger.id
}

const decodeSide = Schema.decodeUnknownOption(Side)

const instantOf = (trigger: HTMLElement): Option.Option<typeof Instant.Type> => {
	const epochMs = Number(trigger.getAttribute(INSTANT_ATTRIBUTE) ?? Number.NaN)
	const pageNowMs = Number(trigger.getAttribute(NOW_ATTRIBUTE) ?? Number.NaN)
	const nowMs = Number.isFinite(pageNowMs) ? pageNowMs : DateTime.nowUnsafe().epochMilliseconds
	return Number.isFinite(epochMs)
		? Option.some({ epochMs, timeZone: trigger.getAttribute(ZONE_ATTRIBUTE) ?? "", nowMs })
		: Option.none()
}

const personOf = (trigger: HTMLElement): Option.Option<Person> => {
	const name = trigger.getAttribute(PERSON_ATTRIBUTE)
	if (name === null || name === "") return Option.none()
	const person: Person = { name }
	const imageUrl = trigger.getAttribute(PERSON_IMAGE_ATTRIBUTE)
	if (imageUrl !== null) person.imageUrl = imageUrl
	const detail = trigger.getAttribute(PERSON_DETAIL_ATTRIBUTE)
	if (detail !== null) person.detail = detail
	return Option.some(person)
}

export const shownOf = (trigger: HTMLElement) => ({
	triggerId: anchorIdOf(trigger),
	shown: {
		text: trigger.getAttribute(CONTENT_ATTRIBUTE) ?? "",
		...Option.match(Option.fromNullishOr(trigger.getAttribute(TITLE_ATTRIBUTE)), {
			onNone: () => ({}),
			onSome: (title) => ({ title }),
		}),
		...Option.match(Option.fromNullishOr(trigger.getAttribute(ICON_ATTRIBUTE)), {
			onNone: () => ({}),
			onSome: (icon) => ({ icon }),
		}),
		...Option.match(Option.fromNullishOr(trigger.getAttribute(TONE_ATTRIBUTE)), {
			onNone: () => ({}),
			onSome: (tone) => ({ tone }),
		}),
		...Option.match(decodeRows(trigger.getAttribute(ROWS_ATTRIBUTE) ?? ""), {
			onNone: () => ({}),
			onSome: (rows) => ({ rows }),
		}),
		...Option.match(Option.fromNullishOr(trigger.getAttribute(FOOTER_ATTRIBUTE)), {
			onNone: () => ({}),
			onSome: (footer) => ({ footer }),
		}),
		...(trigger.hasAttribute(GROUP_ATTRIBUTE) && { isGrouped: true }),
		isIconButton: trigger.getAttribute(LAYOUT_ATTRIBUTE) === "icon-button",
		side: Option.getOrElse(decodeSide(trigger.getAttribute(SIDE_ATTRIBUTE)), (): Side => "top"),
		...Option.match(instantOf(trigger), { onNone: () => ({}), onSome: (instant) => ({ instant }) }),
		...Option.match(personOf(trigger), { onNone: () => ({}), onSome: (person) => ({ person }) }),
	},
})

/** The triggers in a removed subtree that have an id to match; a moved node is still connected. */
export const removedTriggerIds = (node: Node): ReadonlyArray<string> =>
	node instanceof Element && !node.isConnected
		? Arr.map(
				Arr.filter(
					[node, ...node.querySelectorAll(`[${CONTENT_ATTRIBUTE}]`)],
					(element) => element.matches(`[${CONTENT_ATTRIBUTE}]`) && element.id !== "",
				),
				(element) => element.id,
			)
		: []

// The attributes carry plain strings; only a known icon or tone is drawn.
const ICON_NAMES: ReadonlySet<string> = new Set(Rec.keys(ICON_TREES))
const TONES: ReadonlySet<string> = new Set(Rec.keys(TONE_SOFT))
export const isIconName = (name: string): name is IconName => ICON_NAMES.has(name)
export const isTone = (tone: string): tone is Tone => TONES.has(tone)
