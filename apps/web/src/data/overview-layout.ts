import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { Array as Arr, Option, Schema, String as Str } from "effect"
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
const Placement = Schema.Struct({ id: SectionId, x: Schema.Int, y: Schema.Int, w: Schema.Int, h: Schema.Int })
export const Layout = Schema.Struct({
	// Absent for automatic and older order-only layouts. Only desktop positions are saved.
	boxes: Schema.optionalKey(Schema.Array(Placement)),
	order: Schema.NullOr(Schema.Array(SectionId)),
	dismissed: Schema.Array(Idea),
	suggestions: Schema.Boolean,
})
export type Layout = typeof Layout.Type
export const AUTO: Layout = { order: null, dismissed: [], suggestions: true }
const Visit = Schema.Struct({ day: Schema.Int, section: SectionId })
type Visit = typeof Visit.Type
export const HomeState = Schema.Struct({ layout: Layout, visits: Schema.Array(Visit) })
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
const dayOf = (ms: number) => Math.floor(ms / 86_400_000)
export const recentVisits = (rows: readonly Visit[], nowMs: number) => {
	const today = dayOf(nowMs)
	return Arr.dedupeWith(
		Arr.filter(rows, (v) => v.day <= today && v.day > today - 14),
		(a: Visit, b: Visit) => a.day === b.day && a.section === b.section,
	)
}
const layoutJson = Schema.fromJsonString(Layout)
const visitsJson = Schema.fromJsonString(Schema.Array(Visit))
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
})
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
		[...available].sort((a, b) => activeDays(state, b) - activeDays(state, a)),
		4,
	)
export const activeSections = (
	state: HomeState,
	available: readonly SectionId[],
	allowed: readonly SectionId[],
) => {
	const picked = Arr.dedupe(Arr.filter(state.layout.order ?? [], (id) => allowed.includes(id)))
	return picked.length > 0 ? picked : suggestedSections(state, available)
}
export const EditAction = Schema.Literals(["add", "remove", "up", "down"])
export const editSections = (order: readonly SectionId[], id: SectionId, action: typeof EditAction.Type) => {
	const at = order.indexOf(id)
	if (action === "add") return at < 0 ? [...order, id] : order
	if (at < 0 || order.length === 1) return order
	if (action === "remove") return Arr.filter(order, (k) => k !== id)
	const to = at + (action === "up" ? -1 : 1)
	if (to === at || to < 0 || to >= order.length) return order
	const next = Arr.filter(order, (k) => k !== id)
	next.splice(to, 0, id)
	return next
}
