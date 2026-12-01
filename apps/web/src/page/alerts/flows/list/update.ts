import { V2AlertFlow } from "@maple/domain/http/v2"
import { Array as Arr, Effect, Option, Record as Rec, Result, Schema } from "effect"
import { Command } from "foldkit"
import type { PageContext, PageReturn } from "../../../contract"
import { listFlowRuns, listFlows } from "../shared/data"
import { Message, type Model } from "./model"

type Return = PageReturn<Model, Message>

export const FetchFlows = Command.define("FetchAlertFlowsList", {
	messages: [Message.CompletedFetchFlows],
	execute: listFlows.pipe(
		Effect.result,
		Effect.map((result) => Message.CompletedFetchFlows({ result })),
	),
})

/** Each flow's latest run, a few at a time; a run that cannot be read shows as none. */
export const FetchLastRuns = Command.define("FetchAlertFlowsLastRuns", {
	args: { flows: Schema.Array(V2AlertFlow) },
	messages: [Message.CompletedFetchLastRuns],
	execute: ({ flows }) =>
		Effect.forEach(
			flows,
			(flow) =>
				listFlowRuns(flow.id, 1).pipe(
					Effect.map((runs) => [flow.id, Option.getOrNull(Arr.head(runs))] as const),
					Effect.orElseSucceed(() => [flow.id, null] as const),
				),
			{ concurrency: 4 },
		).pipe(Effect.map((entries) => Message.CompletedFetchLastRuns({ runs: Rec.fromEntries(entries) }))),
})

export const init = (_route: unknown, _context: PageContext): Return => ({
	model: { flows: null, failure: null, lastRuns: {} },
	commands: [FetchFlows()],
})

export const update = (model: Model, message: Message, _context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedFetchFlows: ({ result }) =>
			Result.match(result, {
				onSuccess: (flows): Return => ({
					model: { ...model, flows, failure: null },
					commands: flows.length === 0 ? [] : [FetchLastRuns({ flows })],
				}),
				onFailure: (failure): Return => ({ model: { ...model, failure } }),
			}),
		CompletedFetchLastRuns: ({ runs }) => ({ model: { ...model, lastRuns: runs } }),
		ClickedRetry: () => ({ model: { ...model, failure: null }, commands: [FetchFlows()] }),
	})
