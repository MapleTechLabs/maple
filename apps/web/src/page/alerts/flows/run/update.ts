import { AlertFlowId, AlertFlowRunId } from "@maple/domain/http"
import { Effect, Option, Result } from "effect"
import { Command } from "foldkit"
import type { AppRoute } from "../../../../route"
import type { PageContext, PageReturn } from "../../../contract"
import { retrieveFlow, retrieveFlowRun, runIdFromUrl } from "../shared/data"
import { Message, type Model } from "./model"

type Return = PageReturn<Model, Message>

export const FetchRun = Command.define("FetchAlertFlowRun", {
	args: { runId: AlertFlowRunId },
	messages: [Message.CompletedFetchRun],
	execute: ({ runId }) =>
		retrieveFlowRun(runId).pipe(
			Effect.result,
			Effect.map((result) => Message.CompletedFetchRun({ result })),
		),
})

export const FetchRunFlow = Command.define("FetchAlertFlowOfRun", {
	args: { flowId: AlertFlowId },
	messages: [Message.CompletedFetchFlow],
	execute: ({ flowId }) =>
		retrieveFlow(flowId).pipe(
			Effect.result,
			Effect.map((result) => Message.CompletedFetchFlow({ result })),
		),
})

export const init = (
	route: Extract<AppRoute, { readonly _tag: "AlertFlowRun" }>,
	_context: PageContext,
): Return =>
	Option.match(runIdFromUrl(route.runId), {
		onNone: (): Return => ({
			model: {
				runId: null,
				load: "Missing",
				failure: null,
				run: null,
				flow: null,
				isFlowFailed: false,
			},
		}),
		onSome: (runId): Return => ({
			model: { runId, load: "Loading", failure: null, run: null, flow: null, isFlowFailed: false },
			commands: [FetchRun({ runId })],
		}),
	})

export const update = (model: Model, message: Message, _context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedFetchRun: ({ result }) =>
			Result.match(result, {
				onSuccess: (run): Return => ({
					model: { ...model, load: "Ready", run, failure: null },
					commands: [FetchRunFlow({ flowId: run.flow_id })],
				}),
				onFailure: (failure): Return => ({
					model: {
						...model,
						load: failure.code === "alert_flow_run_not_found" ? "Missing" : "Failed",
						failure,
					},
				}),
			}),
		CompletedFetchFlow: ({ result }) =>
			Result.match(result, {
				onSuccess: (flow): Return => ({ model: { ...model, flow, isFlowFailed: false } }),
				// A deleted flow is no failure: its run still reads, with generic step labels.
				onFailure: (failure): Return => ({
					model: { ...model, flow: null, isFlowFailed: failure.code !== "alert_flow_not_found" },
				}),
			}),
		ClickedRetryFlow: () =>
			model.run === null
				? { model }
				: {
						model: { ...model, isFlowFailed: false },
						commands: [FetchRunFlow({ flowId: model.run.flow_id })],
					},
		ClickedRetry: () =>
			model.runId === null
				? { model }
				: { model: { ...model, load: "Loading" }, commands: [FetchRun({ runId: model.runId })] },
	})
