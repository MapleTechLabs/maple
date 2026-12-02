// Baselines: the Foldkit Tools tab's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/agent-sessions/tools/message"
import type { Model } from "../../../../page/agent-sessions/tools/model"
import { init, update } from "../../../../page/agent-sessions/tools/update"
import { view } from "../../../../page/agent-sessions/tools/view"
import { Selection } from "../../../../page/kit/tools/reads"
import {
	failure,
	TOOLS_FACETS,
	TOOLS_NOW,
	TOOLS_STATES,
	TOOLS_WINDOW,
	type ToolsAnswers,
	toolsFixtureOf,
	toolsTotalsOf,
} from "./states"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC", hasLlmEvals: true }

const ReadArgs = Schema.Struct({
	key: Schema.String,
	selection: Schema.optionalKey(Selection),
	isScope: Schema.optionalKey(Schema.Boolean),
	isTab: Schema.optionalKey(Schema.Boolean),
})
const decodeRead = Schema.decodeUnknownOption(ReadArgs)

type Command = Readonly<{ name: string; args?: unknown }>

/** The fixture's answer to one of the page's reads; none for a Command that is not a read. */
const answer = (command: Command, answers: ToolsAnswers): ReadonlyArray<Message> =>
	Option.match(decodeRead(command.args), {
		onNone: () => [],
		onSome: ({ key, selection, isScope, isTab }) => {
			const mode = answers.reads
			const isEmpty = mode === "no-tools"
			const fail = <A>(isFailed: boolean, value: () => A) =>
				isFailed ? Result.fail(failure) : Result.succeed(value())
			if (command.name === "FetchAgentToolsFacets")
				return [Message.CompletedFetchFacets({ key, result: Result.succeed(TOOLS_FACETS) })]
			if (selection === undefined) return []
			const data = toolsFixtureOf(selection)
			switch (command.name) {
				case "FetchAgentToolsSeries": {
					const result = fail(mode === "series-failed" && isScope === true, () =>
						isScope === true
							? { data: isEmpty ? [] : data.scopeSeries, seriesKind: "none" as const }
							: { data: isEmpty ? [] : data.series, seriesKind: data.seriesKind },
					)
					return [
						isScope === true
							? Message.CompletedFetchScopeSeries({ key, result })
							: Message.CompletedFetchSeries({ key, result }),
					]
				}
				case "FetchAgentToolsTotals": {
					const result = fail(mode === "failed", () => toolsTotalsOf(selection))
					return [
						isTab === true
							? Message.CompletedFetchTabTotals({ key, result })
							: Message.CompletedFetchTotals({ key, result }),
					]
				}
				case "FetchAgentToolsBreakdowns": {
					const result = fail(mode === "breakdowns-failed" && isTab !== true, () => ({
						tools: isEmpty ? [] : data.tools,
					}))
					return [
						isTab === true
							? Message.CompletedFetchTabBreakdowns({ key, result })
							: Message.CompletedFetchBreakdowns({ key, result }),
					]
				}
				default:
					return []
			}
		},
	})

/** Runs `message` and every read it asks for, answered, until nothing is left to answer. */
const settle = (model: Model, messages: ReadonlyArray<Message>, answers: ToolsAnswers): Model =>
	Arr.reduce(messages, model, (current, message) => {
		const next = update(current, message, context)
		const replies =
			answers.reads === undefined
				? []
				: Arr.flatMap(next.commands ?? [], (command) => answer(command, answers))
		return settle(next.model, replies, answers)
	})

export const toolsFoldkitModel = (answers: ToolsAnswers): Model => {
	const entered = init({ search: answers.search ?? {} }, context).model
	const resolved = settle(
		entered,
		[Message.CompletedResolveWindow({ window: TOOLS_WINDOW, nowMs: TOOLS_NOW, mode: "Load" })],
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
	const present =
		answers.presence === undefined
			? charted
			: settle(
					charted,
					[Message.CompletedLoadSignalPresence({ result: Result.succeed(answers.presence) })],
					answers,
				)
	return settle(
		present,
		Arr.map(answers.sorts ?? [], (key) => Message.ClickedTableSort({ key })),
		answers,
	)
}

describe("agent tools baselines", () => {
	it.each(TOOLS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(toolsFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
