import type { AlertFlowGraph, AlertFlowMode } from "@maple/domain/alert-flows"
import type { AlertFlowId, AlertFlowRunId } from "@maple/domain/http"
import { AlertFlowPublicId, AlertFlowRunPublicId } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { readAllPages } from "../../../../platform/read-all-pages"
import { AppRoute, hrefOf } from "../../../../route"

// The alert flow reads and writes, as Effects the pages' Commands wrap, and the flow links.

/** Every flow the org has, a page at a time. */
export const listFlows = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	return yield* readAllPages((cursor) => client.alertFlows.list({ query: { limit: 100, cursor } }))
}).pipe(Effect.mapError(toLoadFailure))

export const retrieveFlow = (id: AlertFlowId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.alertFlows.retrieve({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

export const validateFlowGraphRemote = (graph: AlertFlowGraph) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.alertFlows.validate({ payload: { graph } })
	}).pipe(Effect.mapError(toLoadFailure))

export const backtestFlowGraph = (graph: AlertFlowGraph) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.alertFlows.backtest({ payload: { graph, days: 7 } })
	}).pipe(Effect.mapError(toLoadFailure))

export interface FlowDraft {
	readonly name: string
	readonly mode: AlertFlowMode
	readonly enabled: boolean
	readonly graph: AlertFlowGraph
}

/** Creates the flow, or updates it; the graph is sent only when it changed, so a rename keeps the version. */
export const saveFlow = (editingId: AlertFlowId | null, draft: FlowDraft, isGraphChanged: boolean) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		if (editingId === null) return yield* client.alertFlows.create({ payload: draft })
		const { graph, ...fields } = draft
		return yield* client.alertFlows.update({
			params: { id: editingId },
			payload: isGraphChanged ? { ...fields, graph } : fields,
		})
	}).pipe(Effect.mapError(toLoadFailure))

/** Deletes the flow and stops its runs, which resolves an incident they still have open. */
export const deleteFlow = (id: AlertFlowId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		yield* client.alertFlows.delete({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

export const listFlowRuns = (id: AlertFlowId, limit: number) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const page = yield* client.alertFlows.listRuns({ params: { id }, query: { limit } })
		return page.data
	}).pipe(Effect.mapError(toLoadFailure))

export const retrieveFlowRun = (id: AlertFlowRunId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.alertFlowRuns.retrieve({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

/** A status page and its components, as the status page node's pickers list them. */
export const StatusPageTarget = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	components: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
})
export type StatusPageTarget = typeof StatusPageTarget.Type

/** Each status page with its components, for the status page node's pickers. */
export const listStatusPageTargets = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	const pages = yield* readAllPages((cursor) => client.statusPages.list({ query: { limit: 100, cursor } }))
	return yield* Effect.forEach(pages, (page) =>
		readAllPages((cursor) =>
			client.statusPages.listComponents({ params: { id: page.id }, query: { limit: 100, cursor } }),
		).pipe(
			Effect.map((components) => ({
				id: page.id,
				name: page.name,
				components: Arr.map(components, (component) => ({ id: component.id, name: component.name })),
			})),
		),
	)
}).pipe(Effect.mapError(toLoadFailure))

const encodeFlowId = Schema.encodeSync(AlertFlowPublicId)
const decodeFlowId = Schema.decodeUnknownOption(AlertFlowPublicId)
const encodeRunId = Schema.encodeSync(AlertFlowRunPublicId)
const decodeRunId = Schema.decodeUnknownOption(AlertFlowRunPublicId)

export const flowIdFromUrl = (raw: string): Option.Option<AlertFlowId> => decodeFlowId(raw)
export const runIdFromUrl = (raw: string): Option.Option<AlertFlowRunId> => decodeRunId(raw)

export const flowsHref = (): string => hrefOf(AppRoute.AlertFlows())
export const flowHref = (id: AlertFlowId): string => hrefOf(AppRoute.AlertFlow({ flowId: encodeFlowId(id) }))
export const runHref = (id: AlertFlowRunId): string =>
	hrefOf(AppRoute.AlertFlowRun({ runId: encodeRunId(id) }))
export const newFlowHref = (
	search: { readonly template?: string; readonly fromRule?: string } = {},
): string => hrefOf(AppRoute.AlertFlowNew({ search }))

/** 404 on a read or a write: the flow was deleted elsewhere. */
export const FLOW_NOT_FOUND_CODE = "alert_flow_not_found"
