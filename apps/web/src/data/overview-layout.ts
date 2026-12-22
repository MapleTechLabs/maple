import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { Array as Arr, Number as Num, Option, Order, Schema, String as Str } from "effect"
import type { AppRoute } from "../route"

export const SectionId = Schema.Literals([
	"cost",
	"infra",
	"reviews",
	"services",
	"web",
	"errors",
	"agents",
	"deployments",
	"telemetry",
])
export type SectionId = typeof SectionId.Type
export const Idea = Schema.Literals(["budget", "postMerge", "map"])
export type Idea = typeof Idea.Type
export const CardSize = Schema.Literals(["s", "m", "l"])
export type CardSize = typeof CardSize.Type
const CardPref = Schema.Struct({
	id: SectionId,
	size: Schema.NullOr(CardSize),
	view: Schema.NullOr(Schema.String),
})
export const Layout = Schema.Struct({
	// Only cards whose size or view was changed. Absent on automatic and older layouts.
	cards: Schema.optionalKey(Schema.Array(CardPref)),
	// `null` keeps the automatic ranking, whatever the cards hold.
	order: Schema.NullOr(Schema.Array(SectionId)),
	dismissed: Schema.Array(Idea),
	suggestions: Schema.Boolean,
})
export type Layout = typeof Layout.Type
export const AUTO: Layout = { order: null, dismissed: [], suggestions: true }
export const isCustom = (layout: Layout) => layout.order !== null || (layout.cards?.length ?? 0) > 0
const prefOf = (layout: Layout, id: SectionId) =>
	Option.getOrUndefined(Arr.findFirst(layout.cards ?? [], (card) => card.id === id))
/** Telemetry holds four charts, so it starts on a row of its own. */
export const sizeOf = (layout: Layout, id: SectionId): CardSize =>
	prefOf(layout, id)?.size ?? (id === "telemetry" ? "l" : "m")
export const viewOf = (layout: Layout, id: SectionId) => prefOf(layout, id)?.view ?? null
export const withCard = (
	layout: Layout,
	id: SectionId,
	patch: { readonly size?: CardSize; readonly view?: string },
): Layout => {
	const current = prefOf(layout, id) ?? { id, size: null, view: null }
	return {
		...layout,
		cards: [...Arr.filter(layout.cards ?? [], (card) => card.id !== id), { ...current, ...patch }],
	}
}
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
/** A card's size, and whether the user chose it. */
export const slotOf = (layout: Layout, id: SectionId) => ({
	size: sizeOf(layout, id),
	isChosen: (prefOf(layout, id)?.size ?? null) !== null,
})
/** Columns out of twelve by page width; every card is full width on a narrow page. */
const COLUMNS = { mid: { s: 6, m: 6, l: 12 }, wide: { s: 4, m: 6, l: 12 } } as const
/**
 * Columns per card, in order. A row that would end short gives its spare columns to its last
 * automatically sized card, so the default layout has no holes and a chosen size is kept.
 */
export const spansOf = (slots: ReadonlyArray<ReturnType<typeof slotOf>>, tier: keyof typeof COLUMNS) => {
	const columns = Arr.map(slots, (slot) => COLUMNS[tier][slot.size])
	// A card that does not fit the row starts the next one.
	const rows = Arr.reduce(columns, Arr.empty<{ cards: number[]; used: number }>(), (rows, span, i) => {
		const row = rows.at(-1)
		return row === undefined || Num.sum(row.used, span) > 12
			? [...rows, { cards: [i], used: span }]
			: [...rows.slice(0, -1), { cards: [...row.cards, i], used: Num.sum(row.used, span) }]
	})
	const stretched = Arr.map(rows, (row) => ({
		card: Option.getOrNull(Arr.findLast(row.cards, (i) => slots[i]?.isChosen === false)),
		spare: Num.subtract(12, row.used),
	}))
	return Arr.map(columns, (span, i) =>
		Num.sum(span, Option.getOrUndefined(Arr.findFirst(stretched, (row) => row.card === i))?.spare ?? 0),
	)
}
const Visit = Schema.Struct({ day: Schema.Int, section: SectionId })
type Visit = typeof Visit.Type
export const HomeState = Schema.Struct({
	layout: Layout,
	visits: Schema.Array(Visit),
	/** The suggested cards the last visit settled on: this visit opens on them, before any probe. */
	shown: Schema.optionalKey(Schema.Array(SectionId)),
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
export const readHome = (key: string, nowMs: number): HomeState => ({
	layout: Option.getOrElse(Option.flatMap(readLocalStorage(key), decodeLayout), () => AUTO),
	visits: visitsAt(key, nowMs),
	...Option.match(Option.flatMap(readLocalStorage(key + ".shown"), decodeShown), {
		onNone: () => undefined,
		onSome: (shown) => ({ shown }),
	}),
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
export const editSections = (order: readonly SectionId[], id: SectionId, action: typeof EditAction.Type) => {
	const at = order.indexOf(id)
	if (action === "add") return at < 0 ? [...order, id] : order
	if (at < 0 || order.length === 1) return order
	if (action === "remove") return Arr.filter(order, (k) => k !== id)
	const to = action === "earlier" ? Num.decrement(at) : Num.increment(at)
	if (to < 0 || to >= order.length) return order
	const next = Arr.filter(order, (k) => k !== id)
	next.splice(to, 0, id)
	return next
}
/** A drop lands the dragged section before or after the one it was dropped on. */
export const moveSection = (
	order: readonly SectionId[],
	id: SectionId,
	target: SectionId,
	after: boolean,
) => {
	if (id === target || !order.includes(id) || !order.includes(target)) return order
	const next = Arr.filter(order, (k) => k !== id)
	const at = next.indexOf(target)
	next.splice(after ? Num.increment(at) : at, 0, id)
	return Arr.every(next, (k, i) => k === order[i]) ? order : next
}
