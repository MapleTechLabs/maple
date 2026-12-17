// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { CostSourcesResponse, GithubIntegrationStatus } from "@maple/domain/http"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { AsyncResult } from "effect/reactivity"
import { Array as Arr, Schema } from "effect"
import type { NativePageContext } from "../../context"
import {
	AUTO,
	activeDays,
	activeSections,
	homeKey,
	SectionId,
	Layout,
	Idea,
	type HomeState,
} from "../../data/overview-layout"
import { resolveWindow } from "../../data/time-range"
import { presentSources, surfacesOf } from "../infra/overview/derive"
import { hasSynced } from "../cost/shared/derive"
import type { SourceId } from "../infra/overview/sources"

/** No card is held or hovered by a drag. */
export const idleDrag = { dragging: null, drop: null }
export const HomeModel = Schema.Struct({
	/** The card a drag holds, and the card and side it would land on. */
	dragging: Schema.NullOr(SectionId),
	drop: Schema.NullOr(Schema.Struct({ id: SectionId, after: Schema.Boolean })),
	/** Read to screen readers after a move, since nothing else says where the card went. */
	announcement: Schema.String,
	saved: Schema.NullOr(Schema.Struct({ key: Schema.String, layout: Layout })),
	/** The browser refused the last layout write, so `saved` only lasts for this visit. */
	isUnsaved: Schema.Boolean,
	/** The card just removed and the layout to go back to, until Undo or the next change. */
	removed: Schema.NullOr(
		// `id` is `null` after going back to the suggested layout.
		Schema.Struct({ id: Schema.NullOr(SectionId), index: Schema.Number, previous: Layout }),
	),
	/** The card an add or Undo just put back; it takes the focus its tile or button gave up. */
	arrived: Schema.NullOr(SectionId),
	/** The suggestion whose preview just closed; its link takes the focus back. */
	returned: Schema.NullOr(Idea),
	/** Counts removals, so an older Undo timer cannot expire a newer one. */
	undoVersion: Schema.Number,
	explaining: Schema.Boolean,
	snoozed: Schema.Boolean,
	preview: Schema.NullOr(Idea),
	budgetPercent: Schema.Number,
})
export type HomeModel = typeof HomeModel.Type
export const initHome: HomeModel = {
	...idleDrag,
	announcement: "",
	saved: null,
	isUnsaved: false,
	removed: null,
	arrived: null,
	returned: null,
	undoVersion: 0,
	explaining: false,
	snoozed: false,
	preview: null,
	budgetPercent: 80,
}

type Result<A> = AsyncResult.AsyncResult<A, unknown>
type Inputs = {
	props: { context: NativePageContext }
	model: { home: HomeModel; refreshVersion: number }
	queries: {
		home: Result<{ key: string; state: HomeState }>
		costSources: Result<CostSourcesResponse>
		github: Result<GithubIntegrationStatus>
		presence: Result<SignalPresences>
		entry: Result<{ nowMs: number }>
		reloadClock: Result<number>
	}
}
export const loaded = <A>(result: Result<A>) => (AsyncResult.isSuccess(result) ? result.value : null)
export const viewerKey = ({ orgId, overviewViewer }: NativePageContext) =>
	overviewViewer ? homeKey(orgId, overviewViewer.userId) : null
const canReadWorkspace = (context: NativePageContext) =>
	context.overviewViewer?.telemetry === true && context.audience === "operator"

const allowedOf = (context: NativePageContext) =>
	Arr.filter(
		SectionId.literals,
		(id) =>
			id === "services" ||
			id === "telemetry" ||
			(id === "deployments" ? context.overviewViewer?.deployments === true : canReadWorkspace(context)),
	)

type PreferenceInputs = Pick<Inputs, "props" | "model"> & { queries: Pick<Inputs["queries"], "home"> }
const preferences = ({ props: { context }, model, queries: q }: PreferenceInputs) => {
	const key = viewerKey(context)
	const stored = loaded(q.home)
	const ready = key !== null && stored?.key === key
	const current = ready ? stored.state : { layout: AUTO, visits: [] }
	const state: HomeState = {
		...current,
		layout: model.home.saved?.key === key ? model.home.saved.layout : current.layout,
	}
	return { key, ready, state }
}

/**
 * An automatic layout needs the probes to rank connected sections, and suggestions need them to
 * say what is not set up. A saved layout with suggestions off can skip hidden sources.
 */
export const workspaceArgs = (s: PreferenceInputs, id: "cost" | "reviews") => {
	const context = s.props.context
	if (!canReadWorkspace(context)) return undefined
	const { ready, state } = preferences(s)
	// A saved layout with no card this viewer may still see falls back to the suggested one.
	const picked = Arr.filter(state.layout.order ?? [], (k) => allowedOf(context).includes(k))
	if (!ready || (picked.length > 0 && !picked.includes(id) && !state.layout.suggestions)) return undefined
	return { orgId: context.orgId }
}

export const infraSources = (context: NativePageContext) => {
	const infra = context.infra
	if (!infra) return []
	const surfaces = surfacesOf(infra.isPresenceFailed ? "failed" : infra.presence, infra)
	// An unavailable probe must not fan out into ten speculative warehouse requests.
	return surfaces._tag === "Every" ? [] : presentSources(surfaces)
}
/** Whether an answered probe says a section has nothing to show yet; `false` while unknown. */
const isMissing = (s: Inputs, id: SectionId): boolean => {
	const { context } = s.props
	switch (id) {
		case "cost":
			// A linked source that has not synced yet is waiting, not missing.
			return loaded(s.queries.costSources)?.sources.length === 0
		case "reviews": {
			const github = loaded(s.queries.github)
			return (
				github !== null &&
				!(github.connected && Arr.some(github.repositories, (repo) => repo.prReviewEnabled))
			)
		}
		case "infra": {
			const infra = context.infra
			// Neither the set remembered from the last visit nor one a failed lookup left standing
			// is an answer about now.
			if (!infra || infra.presence === null || !infra.isConfirmed) return false
			const surfaces = surfacesOf(infra.presence, infra)
			return surfaces._tag === "Only" && presentSources(surfaces)?.length === 0
		}
		case "web":
			return loaded(s.queries.presence)?.sessions?.status === "absent"
		default:
			return false
	}
}
/** A read that is not asked for counts as answered; a refresh keeps the answer it had. */
const hasAnswered = (result: Result<unknown>, isAsked: boolean) => !isAsked || !AsyncResult.isInitial(result)
export const homeOf = (s: Inputs) => {
	const {
		props: { context },
		queries: q,
	} = s
	const { key, ready, state } = preferences(s)
	const sources = loaded(q.costSources)?.sources ?? []
	const github = loaded(q.github)
	const signals = loaded(q.presence)
	const infra = infraSources(context)
	const connected = {
		services: signals?.traces?.status !== "absent",
		cost: hasSynced(sources),
		infra: (infra?.length ?? 0) > 0,
		reviews: github?.connected === true && Arr.some(github.repositories, (repo) => repo.prReviewEnabled),
		web: signals?.sessions?.status === "present",
		agents: activeDays(state, "agents") > 0,
		errors: signals?.traces?.status === "present" && activeDays(state, "errors") > 0,
		deployments: activeDays(state, "deployments") > 0,
		telemetry: true,
	}
	const allowed = allowedOf(context)
	const available = Arr.filter(allowed, (id) => connected[id])
	// A new installation still needs the service setup state.
	if (available.length === 1 && available[0] === "telemetry") available.unshift("services")
	const order = activeSections(state, available, allowed)
	// An automatic order ranks by the probes, so it holds until each asked one answered once;
	// cards drawn sooner jump as Cost, Reviews or Web land ahead of them.
	const isPicked = Arr.some(state.layout.order ?? [], (id) => allowed.includes(id))
	const isRanked =
		isPicked ||
		(hasAnswered(q.presence, true) &&
			hasAnswered(q.costSources, workspaceArgs(s, "cost") !== undefined) &&
			hasAnswered(q.github, workspaceArgs(s, "reviews") !== undefined) &&
			infra !== null)
	// A saved order with no card this viewer may still see shows the suggested cards, and reads as such.
	const isArranged = isPicked || Arr.some(state.layout.cards ?? [], (card) => allowed.includes(card.id))
	const hidden = Arr.filter(allowed, (id) => !order.includes(id))
	// Without suggestions, a section that needs setup is one more card to add.
	// So is Code reviews for a viewer who may not set it up: the card says why it is empty.
	const canSetUp = (id: SectionId) => id !== "reviews" || context.overviewViewer?.reviews === true
	const missing = state.layout.suggestions
		? Arr.filter(hidden, (id) => isMissing(s, id) && canSetUp(id))
		: []
	const addable = Arr.filter(hidden, (id) => !missing.includes(id))
	return {
		ready,
		isRanked,
		key,
		state,
		allowed,
		available,
		order,
		isArranged,
		infra,
		connected,
		missing,
		addable,
	}
}
export type Home = ReturnType<typeof homeOf>

/** A read that is not asked for counts as answered; so does a failed one. */
const answered = (result: Result<unknown>, isAsked: boolean) =>
	!isAsked || (!AsyncResult.isInitial(result) && !result.waiting)

/** The layout and the probes that rank and offer sections have answered: the cards this visit opened on. */
export const isSettled = (s: Inputs) =>
	homeOf(s).ready &&
	answered(s.queries.presence, true) &&
	answered(s.queries.costSources, workspaceArgs(s, "cost") !== undefined) &&
	answered(s.queries.github, workspaceArgs(s, "reviews") !== undefined)

/** `overview_viewed`'s props: which cards showed, and what was offered beside them. */
export const viewedProps = (home: Home, context: NativePageContext) => ({
	cards: Arr.join(home.order, ","),
	card_count: home.order.length,
	arranged: home.isArranged,
	setup_offered: Arr.join(home.missing, ","),
	addable: Arr.join(home.addable, ","),
	suggestions: home.state.layout.suggestions,
	// Infrastructure presence comes from the shell and may answer after the page settles.
	infra_checked: context.infra?.isConfirmed === true,
})
/** Until the local layout arrives, avoid starting reads for sections the user hid. */
export const wants = (s: Inputs, ...ids: readonly SectionId[]) => {
	const home = homeOf(s)
	return (home.key === null || home.ready) && Arr.some(ids, (id) => home.order.includes(id))
}
export const windowArgs = (s: Inputs, id: SectionId, preset: "1h" | "24h" | "2w" | "30d") => {
	// The entry window stays snapped until Reload's clock answers, so no read runs on a key in between.
	const reloaded = loaded(s.queries.reloadClock)
	const now = reloaded ?? loaded(s.queries.entry)?.nowMs
	if (now === undefined || !wants(s, id)) return undefined
	const { timeZone, orgId } = s.props.context
	return { orgId, ...resolveWindow({ preset, timeZone, snap: reloaded === null }, now) }
}
export const sourceArgs = (source: SourceId, s: Inputs) => {
	if (!infraSources(s.props.context)?.includes(source)) return undefined
	const window = windowArgs(s, "infra", "1h")
	return window && { ...window, source }
}
export const spendArgs = (s: Inputs) => {
	const window = windowArgs(s, "cost", "2w")
	return window && homeOf(s).connected.cost ? { ...window, generation: 0 } : undefined
}
export const reviewsArgs = (s: Inputs) => {
	const window = windowArgs(s, "reviews", "30d")
	if (!window || !homeOf(s).connected.reviews) return undefined
	return {
		orgId: window.orgId,
		query: { startTime: toEpochMs(window.startTime), endTime: toEpochMs(window.endTime) },
	}
}
