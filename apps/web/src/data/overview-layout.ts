import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { Array as Arr, Number as Num, Option, Order, Schema, String as Str } from "effect"
import type { AppRoute } from "../route"

/** In priority order: it breaks ties in the suggested ranking, so health leads. */
export const SectionId = Schema.Literals([
	"services",
	"infra",
	"cost",
	"reviews",
	"web",
	"errors",
	"agents",
	"deployments",
	"telemetry",
])
export type SectionId = typeof SectionId.Type
export const Idea = Schema.Literals(["budget", "postMerge", "map"])
export type Idea = typeof Idea.Type
/**
 * `main` is the wide column: the sections that can say something is wrong. `side` is the rail beside
 * it. Telemetry holds a row of charts, so it takes the page's width under both.
 */
export type Column = "main" | "side" | "full"
const COLUMN = {
	services: "main",
	infra: "main",
	errors: "main",
	deployments: "main",
	cost: "side",
	reviews: "side",
	agents: "side",
	web: "side",
	telemetry: "full",
} as const satisfies Record<SectionId, Column>
export const columnOf = (id: SectionId): Column => COLUMN[id]
/** The cards that share a card's column, in order. */
export const columnCards = (order: readonly SectionId[], id: SectionId) =>
	Arr.filter(order, (other) => columnOf(other) === columnOf(id))
const CardPref = Schema.Struct({
	id: SectionId,
	// Cards had a size before the page had columns. A tab still on that build drops a layout without
	// the field, so it is written, as `null`, and never read.
	size: Schema.NullOr(Schema.Literals(["s", "m", "l"])),
	view: Schema.NullOr(Schema.String),
})
export const Layout = Schema.Struct({
	// Only cards whose view was changed. Absent on automatic and older layouts.
	cards: Schema.optionalKey(Schema.Array(CardPref)),
	// `null` keeps the automatic ranking, whatever the cards hold.
	order: Schema.NullOr(Schema.Array(SectionId)),
	dismissed: Schema.Array(Idea),
	suggestions: Schema.Boolean,
})
export type Layout = typeof Layout.Type
export const AUTO: Layout = { order: null, dismissed: [], suggestions: true }
const prefOf = (layout: Layout, id: SectionId) =>
	Option.getOrUndefined(Arr.findFirst(layout.cards ?? [], (card) => card.id === id))
export const viewOf = (layout: Layout, id: SectionId) => prefOf(layout, id)?.view ?? null
export const withView = (layout: Layout, id: SectionId, view: string): Layout => ({
	...layout,
	cards: [...Arr.filter(layout.cards ?? [], (card) => card.id !== id), { id, size: null, view }],
})
/** A new order keeps saved cards this viewer may not see right now, so they return with access. */
export const withOrder = (
	layout: Layout,
	allowed: readonly SectionId[],
	order: readonly SectionId[],
): Layout => ({
	...layout,
	order: [...order, ...Arr.filter(layout.order ?? [], (id) => !allowed.includes(id))],
})
/** An order with a card put back where it was, or at the end if the order got shorter. */
export const pinCard = (order: readonly SectionId[], id: SectionId, index: number) => {
	const at = Num.min(index, order.length)
	return [...order.slice(0, at), id, ...order.slice(at)]
}
const Visit = Schema.Struct({ day: Schema.Int, section: SectionId })
type Visit = typeof Visit.Type
export const HomeState = Schema.Struct({
	layout: Layout,
	visits: Schema.Array(Visit),
	/** The suggested cards the last visit settled on: this visit opens on them, before any probe. */
	shown: Schema.optionalKey(Schema.Array(SectionId)),
	/** Each card's height with its answer last visit, by `heightKey`: this visit reserves it. */
	heights: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
})
export type HomeState = typeof HomeState.Type

export const homeKey = (orgId: string, userId: string) =>
	`maple.overview.v1.${encodeURIComponent(orgId)}/${encodeURIComponent(userId)}`

/** Keep only the coarse area and UTC day, never a URL, query, identifier or timestamp. */
export const sectionForRoute = (tag: AppRoute["_tag"]): SectionId | null => {
	if (Str.startsWith("Infra")(tag)) return "infra"
	if (Str.startsWith("CodeReview")(tag)) return "reviews"
	if (Str.startsWith("AgentSession")(tag)) return "agents"
	if (Str.startsWith("Cost")(tag)) return "cost"
	switch (tag) {
		case "Analytics":
			return "web"
		case "Deployments":
			return "deployments"
		case "Services":
		case "Service":
		case "ServiceMap":
			return "services"
		case "Errors":
		case "ErrorIssue":
		case "ErrorIssues":
			return "errors"
		case "Logs":
		case "Log":
		case "Metrics":
		case "Metric":
		case "Traces":
		case "Trace":
			return "telemetry"
		default:
			return null
	}
}
const DAY = 86_400_000
/** Whole UTC days since the epoch. */
const dayOf = (ms: number) => Num.divideUnsafe(Num.subtract(ms, Num.remainder(ms, DAY)), DAY)
export const recentVisits = (rows: readonly Visit[], nowMs: number) => {
	const today = dayOf(nowMs)
	return Arr.dedupeWith(
		Arr.filter(rows, (v) => v.day <= today && v.day > Num.subtract(today, 14)),
		(a: Visit, b: Visit) => a.day === b.day && a.section === b.section,
	)
}
const layoutJson = Schema.fromJsonString(Layout)
const visitsJson = Schema.fromJsonString(Schema.Array(Visit))
const shownJson = Schema.fromJsonString(Schema.Array(SectionId))
const decodeShown = Schema.decodeUnknownOption(shownJson)
/** Text wraps by width, so heights hold only for the window width they were measured at. */
const Heights = Schema.Struct({ width: Schema.Number, cards: Schema.Record(Schema.String, Schema.Number) })
const heightsJson = Schema.fromJsonString(Heights)
const decodeHeights = Schema.decodeUnknownOption(heightsJson)
/** A card's views differ in height, so each is remembered on its own. */
export const heightKey = (id: SectionId, view: string | null) => (view === null ? id : `${id}.${view}`)
const heightsAt = (key: string, width: number): Readonly<Record<string, number>> =>
	Option.getOrElse(
		Option.map(
			Option.filter(
				Option.flatMap(readLocalStorage(key + ".heights"), decodeHeights),
				(stored) => stored.width === width,
			),
			(stored) => stored.cards,
		),
		() => ({}),
	)
/** Keeps a card's height for the next visit; a refused write only costs it the reserved space. */
export const saveHeight = (key: string, card: string, height: number, width: number) => {
	const cards = heightsAt(key, width)
	if (cards[card] !== height)
		writeLocalStorage(
			key + ".heights",
			Schema.encodeSync(heightsJson)({ width, cards: { ...cards, [card]: height } }),
		)
}
const decodeLayout = Schema.decodeUnknownOption(layoutJson)
const decodeVisits = Schema.decodeUnknownOption(visitsJson)
const visitsAt = (key: string, nowMs: number) =>
	recentVisits(
		Option.getOrElse(Option.flatMap(readLocalStorage(key + ".visits"), decodeVisits), () => []),
		nowMs,
	)
export const recordVisit = (key: string, section: SectionId, nowMs: number) => {
	const visits = visitsAt(key, nowMs)
	const day = dayOf(nowMs)
	if (!Arr.some(visits, (v) => v.section === section && v.day === day))
		writeLocalStorage(key + ".visits", Schema.encodeSync(visitsJson)([...visits, { section, day }]))
}
export const readHome = (key: string, nowMs: number, width: number): HomeState => ({
	layout: Option.getOrElse(Option.flatMap(readLocalStorage(key), decodeLayout), () => AUTO),
	visits: visitsAt(key, nowMs),
	...Option.match(Option.flatMap(readLocalStorage(key + ".shown"), decodeShown), {
		onNone: () => undefined,
		onSome: (shown) => ({ shown }),
	}),
	heights: heightsAt(key, width),
})
/** Keeps the suggested cards for the next visit; a refused write only costs it the early start. */
export const saveShown = (key: string, shown: readonly SectionId[]) =>
	writeLocalStorage(key + ".shown", Schema.encodeSync(shownJson)(shown))
export const saveLayout = (key: string, layout: Layout) => {
	const encoded = Schema.encodeSync(layoutJson)(layout)
	writeLocalStorage(key, encoded)
	return Option.contains(readLocalStorage(key), encoded)
}

export const activeDays = (state: HomeState, id: SectionId) =>
	Arr.filter(state.visits, (v) => v.section === id).length

/** Workspace priority breaks ties. Never overwrite an explicit order when access changes. */
export const suggestedSections = (state: HomeState, available: readonly SectionId[]) =>
	Arr.take(
		Arr.sort(
			available,
			Order.mapInput(Order.flip(Num.Order), (id: SectionId) => activeDays(state, id)),
		),
		4,
	)
/** The user's order, else the suggested cards already on screen or shown last visit, else a new ranking. */
export const activeSections = (
	state: HomeState,
	available: readonly SectionId[],
	allowed: readonly SectionId[],
) => {
	const visible = (order: readonly SectionId[] | null | undefined) =>
		Arr.dedupe(Arr.filter(order ?? [], (id) => allowed.includes(id)))
	const picked = visible(state.layout.order)
	if (picked.length > 0) return picked
	const shown = visible(state.shown)
	return shown.length > 0 ? shown : suggestedSections(state, available)
}
export const EditAction = Schema.Literals(["add", "remove", "earlier", "later"])
/** The next card up (-1) or down (1) in the same column: what a move swaps with. */
export const neighbourOf = (order: readonly SectionId[], id: SectionId, offset: -1 | 1) => {
	const cards = columnCards(order, id)
	return cards[Num.sum(cards.indexOf(id), offset)]
}
export const editSections = (order: readonly SectionId[], id: SectionId, action: typeof EditAction.Type) => {
	const at = order.indexOf(id)
	if (action === "add") return at < 0 ? [...order, id] : order
	if (at < 0 || order.length === 1) return order
	if (action === "remove") return Arr.filter(order, (k) => k !== id)
	const neighbour = neighbourOf(order, id, action === "earlier" ? -1 : 1)
	return neighbour === undefined ? order : moveSection(order, id, neighbour, action === "later")
}
/** A drop lands the dragged section before or after the one it was dropped on, in its own column. */
export const moveSection = (
	order: readonly SectionId[],
	id: SectionId,
	target: SectionId,
	after: boolean,
) => {
	if (id === target || !order.includes(id) || !order.includes(target)) return order
	if (columnOf(id) !== columnOf(target)) return order
	const next = Arr.filter(order, (k) => k !== id)
	const at = next.indexOf(target)
	next.splice(after ? Num.increment(at) : at, 0, id)
	return Arr.every(next, (k, i) => k === order[i]) ? order : next
}
