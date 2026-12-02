// Baselines: the Foldkit session page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option, Result, Schema } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import type { PageContext } from "../../../../page/contract"
import { parseMarkdownTexts } from "../../../../page/kit/message-response"
import { Message } from "../../../../page/agent-sessions/session/message"
import type { Model } from "../../../../page/agent-sessions/session/model"
import { init, update } from "../../../../page/agent-sessions/session/update"
import { view } from "../../../../page/agent-sessions/session/view"
import { sessionScores } from "../../../../page/agent-sessions/session/view-checks"
import { sessionData } from "../../../../page/agent-sessions/session/derive"
import { sessionHeader } from "../../../../page/agent-sessions/session/view-header"
import { transcript } from "../../../../page/agent-sessions/session/view-transcript"
import {
	textHash,
	transcriptRows as foldkitRows,
} from "../../../../page/agent-sessions/session/transcript-rows"
import { Record as Rec } from "effect"
import { allRowsWindow, openKeysOf, ROWS_STATES } from "./transcript-states"
import { transcriptMarkdown } from "./transcript-rows"
import { detectAnswer } from "../list/states"
import {
	failure,
	SCORES,
	SESSION_ID,
	SESSION_NOW,
	SESSION_STATES,
	type SessionAnswers,
	spansOf,
	TOO_LARGE,
} from "./states"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const contextOf = (answers: SessionAnswers): PageContext => ({
	orgId,
	pinnedNamespace: null,
	timeZone: "UTC",
	hasLlmEvals: answers.isOutsideEvals !== true,
})

const Args = Schema.Struct({
	key: Schema.optionalKey(Schema.String),
	texts: Schema.optionalKey(Schema.Array(Schema.String)),
})
const decodeArgs = Schema.decodeUnknownOption(Args)
const decodeModels = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

type Command = Readonly<{ name: string; args?: unknown }>

const firstPage = (answers: SessionAnswers) => {
	switch (answers.spans) {
		case "failed":
			return Result.fail(failure)
		case "too-large":
			return Result.fail(TOO_LARGE)
		case "empty":
			return Result.succeed({ data: [], nextCursor: null })
		default:
			return Result.succeed({ data: spansOf(answers.spans ?? "findings"), nextCursor: null })
	}
}

/** The fixture's answer to one of the page's Commands; none for one the baselines leave out. */
const answer = (command: Command, answers: SessionAnswers): Promise<ReadonlyArray<Message>> =>
	Option.match(decodeArgs(command.args ?? {}), {
		onNone: () => Promise.resolve([]),
		onSome: ({ key = "", texts = [] }) => {
			switch (command.name) {
				case "ResolveAgentSessionClock":
					return Promise.resolve([
						Message.CompletedResolveClock({ nowMs: SESSION_NOW, locale: "en-US" }),
					])
				case "FetchAgentSessionFirstPage":
					return Promise.resolve(
						answers.spans === undefined
							? []
							: [Message.CompletedFetchFirstPage({ key, result: firstPage(answers) })],
					)
				case "FetchAgentSessionScores":
					return Promise.resolve(
						answers.scores === undefined
							? []
							: [
									Message.CompletedFetchScores({
										key,
										result:
											answers.scores === "failed"
												? Result.fail(failure)
												: Result.succeed(SCORES),
									}),
								],
					)
				case "DetectAgentSessionModels":
					return Promise.resolve([
						Message.CompletedDetectModels({
							key,
							models: detectAnswer(Option.getOrElse(decodeModels(key), () => [])),
						}),
					])
				case "ParseAgentSessionMarkdown":
					return Effect.runPromise(
						Effect.map(parseMarkdownTexts(texts), (parsed) => [
							Message.CompletedParseMarkdown({ parsed }),
						]),
					)
				default:
					return Promise.resolve([])
			}
		},
	})

/** Runs each message and every Command it asks for, answered, until nothing is left to answer. */
const settle = async (
	model: Model,
	messages: ReadonlyArray<Message>,
	answers: SessionAnswers,
): Promise<Model> => {
	const [message, ...rest] = messages
	if (message === undefined) return model
	const next = update(model, message, contextOf(answers))
	const replies = Arr.flatten(
		await Promise.all(Arr.map(next.commands ?? [], (command) => answer(command, answers))),
	)
	return settle(await settle(next.model, replies, answers), rest, answers)
}

export const sessionFoldkitModel = async (answers: SessionAnswers): Promise<Model> => {
	const entered = init({ sessionId: SESSION_ID, search: answers.search ?? {} }, contextOf(answers))
	const replies = Arr.flatten(
		await Promise.all(Arr.map(entered.commands ?? [], (command) => answer(command, answers))),
	)
	return settle(entered.model, replies, answers)
}

// Highlighted code is drawn once the highlighter loaded, so no state depends on load timing.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("agent session baselines", () => {
	it.each(SESSION_STATES)("draws %s", async (name, answers) => {
		const model = await sessionFoldkitModel(answers)
		const html = await foldkitHtml<Message>((h) => view(model, { context: contextOf(answers) }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})

describe("agent session scores baseline", () => {
	it("draws the Scores group", async () => {
		const html = await foldkitHtml<Message>((h) =>
			h.div([h.Class("max-w-3xl")], sessionScores(h, SCORES, undefined)),
		)
		await expect(html).toMatchFileSnapshot("__parity__/scores.html")
	})
})

describe("agent session header baseline", () => {
	it("draws the header over the findings fixture", async () => {
		const model = await sessionFoldkitModel({ spans: "findings" })
		const html = await foldkitHtml<Message>((h) =>
			sessionHeader(h, model, sessionData(model).summary, "UTC"),
		)
		await expect(html).toMatchFileSnapshot("__parity__/header.html")
	})
})

describe("agent session transcript rows baselines", () => {
	it.each(ROWS_STATES)("draws %s", async (name, state) => {
		const settled = await sessionFoldkitModel({ spans: "findings", search: { view: "transcript" } })
		const options = { ...settled.options, showPayloads: state.showPayloads }
		const base = { ...settled, options }
		const rows = foldkitRows(base, sessionData(base))
		const openRows = openKeysOf(rows, state)
		const parsed = await Effect.runPromise(parseMarkdownTexts(transcriptMarkdown(openRows, rows)))
		const model: Model = {
			...base,
			openRows,
			transcriptWindow: allRowsWindow(rows),
			markdown: Rec.fromEntries(
				Arr.map(parsed, ({ text, document }) => [textHash(text), { document }]),
			),
		}
		const html = await foldkitHtml<Message>((h) => transcript(h, model, sessionData(model), "UTC"))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
