// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The agent Tools tab's reads: the series (split and scope), totals, breakdowns, facets and signal
 * presence. Each goes through the app's query cache, so a hovered link
 * warms it and the tab counts share the page's own read when no filter is set.
 */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SignalPresences } from "@maple/views/data/signal-presence"
import { getAiSessionsFacets } from "@maple/web-data/warehouse/ai-sessions"
import {
	getAiToolBreakdowns,
	getAiToolSeries,
	getAiToolTotals,
} from "@maple/web-data/warehouse/ai-session-tools"
import { Effect, Schema } from "effect"
import { Facets } from "../pages/agent-sessions/list/schemas"
import { loadSignalPresences } from "../model/kit/signal-presence"
import { ToolBreakdownRow, ToolSeries, TotalsResult } from "../kit/tools/model"
import { Selection, toInput } from "../kit/tools/reads"
import { AgentSessionsTag } from "./agent-evals"
import { warehouseRead } from "./warehouse"

/** The window's tools, one row each. */
export const Breakdowns = Schema.Struct({ tools: Schema.Array(ToolBreakdownRow) })
export type Breakdowns = typeof Breakdowns.Type

export { Facets, Selection, ToolSeries, TotalsResult }

export const SelectionArgs = Schema.Struct({ orgId: Schema.String, selection: Selection })
export type SelectionArgs = typeof SelectionArgs.Type

export const SeriesArgs = Schema.Struct({
	orgId: Schema.String,
	selection: Selection,
	bucketSeconds: Schema.Number,
	/** One unsplit line (the scope chart and the strip's sparks) instead of a line per tool or model. */
	isScope: Schema.Boolean,
})
export type SeriesArgs = typeof SeriesArgs.Type

export const toolSeriesRead = ({ selection, bucketSeconds, isScope }: SeriesArgs) =>
	warehouseRead(
		getAiToolSeries({
			data: { ...toInput(selection), bucketSeconds, split: isScope ? "none" : undefined },
		}),
	)

export class GetAiToolSeries extends Query.Service<GetAiToolSeries>()("maple/GetAiToolSeries", {
	args: SeriesArgs,
	success: ToolSeries,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(toolSeriesRead)
}

export const toolTotalsRead = ({ selection }: SelectionArgs) =>
	warehouseRead(
		Effect.map(
			getAiToolTotals({ data: { ...toInput(selection), periods: undefined } }),
			(value): TotalsResult => ({
				current: value.current,
				previous: value.previous,
				allSessions: value.allSessions,
				firstSeen: value.firstSeen,
				lastSeen: value.lastSeen,
				description: value.description,
			}),
		),
	)

export class GetAiToolTotals extends Query.Service<GetAiToolTotals>()("maple/GetAiToolTotals", {
	args: SelectionArgs,
	success: TotalsResult,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(toolTotalsRead)
}

export const toolBreakdownsRead = ({ selection }: SelectionArgs) =>
	warehouseRead(
		Effect.map(getAiToolBreakdowns({ data: toInput(selection) }), (value): Breakdowns => ({
			tools: value.tools,
		})),
	)

export class GetAiToolBreakdowns extends Query.Service<GetAiToolBreakdowns>()("maple/GetAiToolBreakdowns", {
	args: SelectionArgs,
	success: Breakdowns,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(toolBreakdownsRead)
}

export const FacetsArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type FacetsArgs = typeof FacetsArgs.Type

export const agentFacetsRead = ({ startTime, endTime }: FacetsArgs) =>
	warehouseRead(getAiSessionsFacets({ data: { startTime, endTime } }))

/** The window's services, models and environments, for the filter selects. */
export class GetAgentFacets extends Query.Service<GetAgentFacets>()("maple/GetAgentFacets", {
	args: FacetsArgs,
	success: Facets,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(agentFacetsRead)
}

/** Whether the org ever sent each signal: the empty state's copy. */
export class ReadAgentPresence extends Query.Service<ReadAgentPresence>()("maple/ReadAgentPresence", {
	args: { orgId: Schema.String },
	success: SignalPresences,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(({ orgId }) =>
		Effect.flatMap(loadSignalPresences(orgId), Effect.fromResult),
	)
}
