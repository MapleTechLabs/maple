/**
 * The turn's own message, as the model is actually sent it.
 *
 * The engine renders an agent's input through `inputPrompt`, and its default — for an agent that
 * declares none — is `JSON.stringify` of the encoded input. For a `Schema.String` input that turns
 * every user turn into a quoted, escape-sequenced literal: the model reads `\n` as two characters,
 * and Agent Sessions replays the turn to the engineer in the same form, which is how an
 * investigation's opening prompt came to render as an escaped blob.
 */
import { OrgId, UserId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { Effect, Layer, Schema, Stream, Array as Arr } from "effect"
import { LanguageModel } from "effect/ai"
import type { Prompt, Response } from "effect/ai"
import * as AiModel from "effect/ai/Model"
import { assert, describe, it } from "vitest"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import { noRepositoryWarmup } from "../../test/chat/tool-executor"
import { layerLlm, type ResolvedModel } from "@maple/ai-platform/llm"
import { runChatTurn } from "./run"
import { makeRunUsage } from "./usage"
import type { TenantContext } from "@maple/domain/http"

const TENANT: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const ANSWER: ReadonlyArray<Response.StreamPartEncoded> = [
	{ type: "text-start", id: "text-1" },
	{ type: "text-delta", id: "text-1", delta: "Looking." },
	{ type: "text-end", id: "text-1" },
	{
		type: "finish",
		reason: "stop",
		usage: { inputTokens: { total: 1, uncached: 1 }, outputTokens: { total: 1, text: 1 } },
	},
]

/** Placeholder provider clients the scripted model never calls; `runChatTurn` requires them. */
const llmClients = layerLlm({})

/** A model that answers once, recording the prompt it was sent. */
const recordingModel = () => {
	const prompts: Array<Prompt.Prompt> = []
	const respond = (options: LanguageModel.ProviderOptions) => {
		prompts.push(options.prompt)
		return ANSWER
	}
	const model: ResolvedModel = {
		provider: "openrouter",
		content: "record",
		name: "scripted",
		limits: { context: 100_000, output: 4_000 },
		layer: AiModel.make(
			"openrouter",
			"scripted",
			Layer.effect(
				LanguageModel.LanguageModel,
				LanguageModel.make({
					generateText: () => Effect.die("the turn streams; generateText is never called"),
					streamText: (options) => Stream.suspend(() => Stream.fromIterable(respond(options))),
				}),
			),
		),
	}
	return { model, prompts }
}

const noTools: McpToolExecutorApi = {
	...noRepositoryWarmup,
	execute: () => Effect.die("no tool call expected"),
}

const userText = (prompt: Prompt.Prompt): string => {
	const userMessages = Arr.filter(prompt.content, (message) => message.role === "user")
	return Arr.join(
		Arr.flatMap(userMessages, (message) =>
			Arr.flatMap(message.content, (part) => (part.type === "text" ? [part.text] : [])),
		),
		"",
	)
}

describe("runChatTurn input", () => {
	it("sends the turn's message verbatim, not as a JSON string literal", async () => {
		const text =
			'<!--maple:context-->\nBegin the investigation. Subject: "checkout" is down.\n<!--/maple:context-->'
		const { model, prompts } = recordingModel()

		await Effect.runPromise(
			runChatTurn({
				sessionId: "org_test:tab-1",
				messageId: "msg-1",
				tenant: TENANT,
				origin: { kind: "app" },
				toolExecutor: noTools,
				model,
				text,
				history: [],
				usage: makeRunUsage(),
				holdsTurn: () => true,
				append: () => {},
			}).pipe(Effect.provide(llmClients)),
		)

		assert.lengthOf(prompts, 1)
		assert.equal(userText(Arr.getUnsafe(prompts, 0)), text)
	})
})
