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

import { GridGesture, KeyboardMove } from "../dashboards/view/layout"

export const idleGrid = { gesture: null, keyboardMove: null, gridAnnouncement: "" }
export const HomeModel = Schema.Struct({
	gridWidth: Schema.Number,
	gesture: Schema.NullOr(GridGesture),
	keyboardMove: Schema.NullOr(KeyboardMove),
	gridAnnouncement: Schema.String,
	pickerOpen: Schema.Boolean,
	saved: Schema.NullOr(Schema.Struct({ key: Schema.String, layout: Layout })),
	draft: Schema.NullOr(Layout),
	explaining: Schema.Boolean,
	snoozed: Schema.Boolean,
	preview: Schema.NullOr(Idea),
	budgetPercent: Schema.Number,
})
export type HomeModel = typeof HomeModel.Type
export const initHome: HomeModel = {
	...idleGrid,
	gridWidth: 0,
	pickerOpen: false,
	saved: null,
	draft: null,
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

type PreferenceInputs = Pick<Inputs, "props" | "model"> & { queries: Pick<Inputs["queries"], "home"> }
const preferences = ({ props: { context }, model, queries: q }: PreferenceInputs) => {
	const key = viewerKey(context)
	const stored = loaded(q.home)
	const ready = key !== null && stored?.key === key
	const current = ready ? stored.state : { layout: AUTO, visits: [] }
	const state: HomeState = {
		...current,
		layout:
			model.home.draft ?? (model.home.saved?.key === key ? model.home.saved.layout : current.layout),
	}
	return { key, ready, state }
}

/** An automatic layout needs the probes to rank connected sections. A saved layout can skip hidden sources. */
export const workspaceArgs = (s: PreferenceInputs, id: "cost" | "reviews") => {
	const context = s.props.context
	if (!canReadWorkspace(context)) return undefined
	const { ready, state } = preferences(s)
	const order = state.layout.order
	if (!ready || (order !== null && !order.includes(id))) return undefined
	return { orgId: context.orgId }
}

export const infraSources = (context: NativePageContext) => {
	const infra = context.infra
	if (!infra) return []
	const surfaces = surfacesOf(infra.isPresenceFailed ? "failed" : infra.presence, infra)
	// An unavailable probe must not fan out into ten speculative warehouse requests.
	return surfaces._tag === "Every" ? [] : presentSources(surfaces)
}
export const homeOf = (s: Inputs) => {
	const {
		props: { context },
		queries: q,
	} = s
	const { key, ready, state } = preferences(s)
	const viewer = context.overviewViewer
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
	const allowed = Arr.filter(
		SectionId.literals,
		(id) =>
			id === "services" ||
			id === "telemetry" ||
			(id === "deployments" ? viewer?.deployments === true : canReadWorkspace(context)),
	)
	const available = Arr.filter(allowed, (id) => connected[id])
	// A new installation still needs the service setup state.
	if (available.length === 1 && available[0] === "telemetry") available.unshift("services")
	const order = activeSections(state, available, allowed)
	return { ready, key, state, allowed, available, order, infra, connected }
}
export type Home = ReturnType<typeof homeOf>
/** Until the local layout arrives, avoid starting reads for sections the user hid. */
export const wants = (s: Inputs, ...ids: readonly SectionId[]) => {
	const home = homeOf(s)
	return (home.key === null || home.ready) && Arr.some(ids, (id) => home.order.includes(id))
}
export const windowArgs = (s: Inputs, id: SectionId, preset: "1h" | "24h" | "2w" | "30d") => {
	const now = loaded(s.queries.reloadClock) ?? loaded(s.queries.entry)?.nowMs
	if (now === undefined || !wants(s, id)) return undefined
	const { timeZone, orgId } = s.props.context
	return { orgId, ...resolveWindow({ preset, timeZone, snap: s.model.refreshVersion === 0 }, now) }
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
