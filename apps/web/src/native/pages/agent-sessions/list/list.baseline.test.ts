// Baselines: the Foldkit sessions list's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/agent-sessions/list/message"
import type { Model } from "../../../../page/agent-sessions/list/model"
import { init, update } from "../../../../page/agent-sessions/list/update"
import { view } from "../../../../page/agent-sessions/list/view"
import {
	detailsOf,
	detectAnswer,
	failure,
	FULL_PAGE,
	LIST_DISTRIBUTIONS,
	LIST_EVALUATORS,
	LIST_FACETS,
	LIST_NOW,
	LIST_ROWS,
	LIST_STATES,
	LIST_TAB_WINDOW,
	LIST_WINDOW,
	type ListAnswers,
	TAB_SESSIONS,
	TAB_TOOLS,
} from "./states"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const contextOf = (answers: ListAnswers): PageContext => ({
	orgId,
	pinnedNamespace: null,
	timeZone: "UTC",
	hasLlmEvals: answers.isOutsideEvals !== true,
})

const Args = Schema.Struct({
	key: Schema.optionalKey(Schema.String),
	detailsKey: Schema.optionalKey(Schema.String),
	rows: Schema.optionalKey(Schema.Array(Schema.Struct({ sessionId: Schema.String }))),
})
const decodeArgs = Schema.decodeUnknownOption(Args)
const decodeModels = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

type Command = Readonly<{ name: string; args?: unknown }>

const rowsOf = (answers: ListAnswers) =>
	answers.reads === "empty" ? [] : answers.reads === "full" ? FULL_PAGE : LIST_ROWS

/** The fixture's answer to one of the page's reads; none for a Command that is not a read. */
const answer = (command: Command, answers: ListAnswers): ReadonlyArray<Message> => {
	const mode = answers.reads
	if (mode === undefined) return []
	return Option.match(decodeArgs(command.args), {
		onNone: () => [],
		onSome: ({ key = "", detailsKey = "", rows = [] }) => {
			switch (command.name) {
				case "FetchAgentSessionsFirstPage": {
					const data = rowsOf(answers)
					return [
						Message.CompletedFetchFirstPage({
							key,
							result:
								mode === "failed"
									? Result.fail(failure)
									: Result.succeed({ data, ranked: data.length }),
						}),
					]
				}
				case "FetchAgentSessionsFacets":
					return [
						Message.CompletedFetchFacets({
							key,
							result:
								mode === "facets-failed" || mode === "failed"
									? Result.fail(failure)
									: Result.succeed(LIST_FACETS),
						}),
					]
				case "FetchAgentSessionsDistributions":
					return [
						Message.CompletedFetchDistributions({
							key,
							result: Result.succeed(LIST_DISTRIBUTIONS),
						}),
					]
				case "FetchAgentSessionsEvaluators":
					return [
						Message.CompletedFetchEvaluators({ key, result: Result.succeed(LIST_EVALUATORS) }),
					]
				case "FetchAgentSessionsTabSessions":
					return [Message.CompletedFetchTabSessions({ key, result: Result.succeed(TAB_SESSIONS) })]
				case "FetchAgentSessionsTabTools":
					return [Message.CompletedFetchTabTools({ key, result: Result.succeed(TAB_TOOLS) })]
				case "DetectAgentSessionsModels":
					return [
						Message.CompletedDetectModels({
							key,
							models: detectAnswer(Option.getOrElse(decodeModels(key), () => [])),
						}),
					]
				case "FetchAgentSessionDetails": {
					const ids = Arr.map(rows, (row) => row.sessionId)
					const all = rowsOf(answers)
					return [
						Message.CompletedFetchDetails({
							detailsKey,
							sessionIds: ids,
							result: Result.succeed(
								Arr.map(
									Arr.filter(all, (row) => ids.includes(row.sessionId)),
									detailsOf,
								),
							),
						}),
					]
				}
				default:
					return []
			}
		},
	})
}

/** Runs each message and every read it asks for, answered, until nothing is left to answer. */
const settle = (model: Model, messages: ReadonlyArray<Message>, answers: ListAnswers): Model =>
	Arr.reduce(messages, model, (current, message) => {
		const next = update(current, message, contextOf(answers))
		const replies = Arr.flatMap(next.commands ?? [], (command) => answer(command, answers))
		return settle(next.model, replies, answers)
	})

export const listFoldkitModel = (answers: ListAnswers): Model => {
	const entered = init({ search: answers.search ?? {} }, contextOf(answers)).model
	const steps: ReadonlyArray<Message> = [
		// The rail mounts with the page.
		Message.MountedFilterRail(),
		Message.CompletedResolveWindow({
			window: LIST_WINDOW,
			tabWindow: LIST_TAB_WINDOW,
			nowMs: LIST_NOW,
			mode: "Load",
		}),
		...(answers.presence === undefined
			? []
			: [Message.CompletedLoadSignalPresence({ result: Result.succeed(answers.presence) })]),
		...(answers.isPainted === true ? [Message.PaintedTable()] : []),
		...(answers.isLoadingMore === true ? [Message.ReachedListEnd()] : []),
	]
	return settle(entered, steps, answers)
}

describe("agent sessions list baselines", () => {
	it.each(LIST_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) =>
			view(listFoldkitModel(answers), { context: contextOf(answers) }, h),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
