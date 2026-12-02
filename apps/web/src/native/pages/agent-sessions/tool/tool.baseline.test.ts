// Baselines: the Foldkit Tool page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as ErrorModal from "../../../../page/agent-sessions/tool/error-modal-model"
import { Message } from "../../../../page/agent-sessions/tool/message"
import type { Model } from "../../../../page/agent-sessions/tool/model"
import { init, update } from "../../../../page/agent-sessions/tool/update"
import { view } from "../../../../page/agent-sessions/tool/view"
import {
	errorDetailOf,
	errorSamplesOf,
	failure,
	TOOL_FACETS,
	TOOL_NOW,
	TOOL_STATES,
	TOOL_WINDOW,
	type ToolAnswers,
	toolErrorsOf,
	toolFixtureOf,
	toolSessionsOf,
	toolTotalsOf,
} from "./states"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC", hasLlmEvals: true }

const Args = Schema.Struct({
	key: Schema.String,
	fingerprint: Schema.optionalKey(Schema.String),
	session: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
	variant: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
})
const decodeArgs = Schema.decodeUnknownOption(Args)

type Command = Readonly<{ name: string; args?: unknown }>

const toolOf = (answers: ToolAnswers) => answers.tool ?? "submit_candidate"

/** The fixture's answer to one of the page's reads; none for a Command that is not a read. */
const answer = (command: Command, answers: ToolAnswers, model: Model): ReadonlyArray<Message> =>
	Option.match(decodeArgs(command.args), {
		onNone: () => [],
		onSome: ({ key, fingerprint, session, variant }) => {
			const mode = answers.reads
			const tool = toolOf(answers)
			const filters = model.search
			const fail = <A>(isFailed: boolean, value: () => A) =>
				isFailed ? Result.fail(failure) : Result.succeed(value())
			const modal = (message: ErrorModal.Message) => [Message.GotErrorModalMessage({ message })]
			switch (command.name) {
				case "FetchAgentToolSeries":
					return [
						Message.CompletedFetchSeries({
							key,
							result: Result.succeed({
								data: toolFixtureOf(tool, filters).series,
								seriesKind: "none",
							}),
						}),
					]
				case "FetchAgentToolTotals":
					return [
						Message.CompletedFetchTotals({
							key,
							result: fail(mode === "failed", () => toolTotalsOf(tool, filters)),
						}),
					]
				case "FetchAgentToolErrors":
					return [
						Message.CompletedFetchErrors({
							key,
							result: fail(mode === "errors-failed", () => ({ data: toolErrorsOf(tool) })),
						}),
					]
				case "FetchAgentToolSessions":
					return [
						Message.CompletedFetchSessions({
							key,
							result: fail(mode === "sessions-failed", () => ({
								data: toolSessionsOf(tool, filters),
							})),
						}),
					]
				case "FetchAgentToolFacets":
					return [Message.CompletedFetchFacets({ key, result: Result.succeed(TOOL_FACETS) })]
				case "FetchAgentToolErrorDetail": {
					const detail = errorDetailOf(tool, fingerprint ?? "")
					return answers.modal === "pending" || detail === undefined
						? []
						: modal(
								ErrorModal.Message.CompletedFetchDetail({
									key,
									result: Result.succeed(detail),
								}),
							)
				}
				case "FetchAgentToolErrorSamples":
					return answers.modal === "pending"
						? []
						: modal(
								ErrorModal.Message.CompletedFetchSamples({
									key,
									result: Result.succeed(
										errorSamplesOf(tool, fingerprint ?? "", {
											session: session ?? undefined,
											variant: variant ?? undefined,
										}),
									),
								}),
							)
				default:
					return []
			}
		},
	})

/** Runs `messages` and every read they ask for, answered, until nothing is left to answer. */
const settle = (model: Model, messages: ReadonlyArray<Message>, answers: ToolAnswers): Model =>
	Arr.reduce(messages, model, (current, message) => {
		const next = update(current, message, context)
		const replies =
			answers.reads === undefined
				? []
				: Arr.flatMap(next.commands ?? [], (command) => answer(command, answers, next.model))
		return settle(next.model, replies, answers)
	})

export const toolFoldkitModel = (answers: ToolAnswers): Model => {
	const entered = init({ toolName: toolOf(answers), search: answers.search ?? {} }, context).model
	const resolved = settle(
		entered,
		[Message.CompletedResolveWindow({ window: TOOL_WINDOW, nowMs: TOOL_NOW, mode: "Load" })],
		answers,
	)
	const charted =
		answers.isChartReady === true
			? settle(
					resolved,
					[Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
					answers,
				)
			: resolved
	return settle(
		charted,
		[
			...Arr.map(answers.sorts ?? [], (key) => Message.ClickedErrorsSort({ key })),
			...(answers.isErrorsExpanded === true ? [Message.ToggledErrorsExpanded()] : []),
		],
		answers,
	)
}

describe("agent tool baselines", () => {
	it.each(TOOL_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(toolFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
