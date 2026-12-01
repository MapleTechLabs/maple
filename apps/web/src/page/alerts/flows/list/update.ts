import { Effect, Result } from "effect"
import { Command } from "foldkit"
import type { PageContext, PageReturn } from "../../../contract"
import { listFlows } from "../shared/data"
import { Message, type Model } from "./model"

type Return = PageReturn<Model, Message>

export const FetchFlows = Command.define("FetchAlertFlowsList", {
	messages: [Message.CompletedFetchFlows],
	execute: listFlows.pipe(
		Effect.result,
		Effect.map((result) => Message.CompletedFetchFlows({ result })),
	),
})

export const init = (_route: unknown, _context: PageContext): Return => ({
	model: { flows: null, failure: null },
	commands: [FetchFlows()],
})

export const update = (model: Model, message: Message, _context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedFetchFlows: ({ result }) =>
			Result.match(result, {
				onSuccess: (flows): Return => ({ model: { ...model, flows, failure: null } }),
				onFailure: (failure): Return => ({ model: { ...model, failure } }),
			}),
		ClickedRetry: () => ({ model: { ...model, failure: null }, commands: [FetchFlows()] }),
	})
