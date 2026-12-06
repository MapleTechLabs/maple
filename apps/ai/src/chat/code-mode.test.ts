/**
 * `run_code` through the real engine, a scripted model and the in-process executor: what a program
 * can call, what it cannot, and which runs are offered the tool at all.
 */
import { makeRecordingTracer, spansNamed } from "@maple/backend/testing/recording-tracer"
import * as Policy from "@maple/domain/policy"
import { OrgId, UserId } from "@maple/domain"
import { inProcessCodeExecutorLayer } from "@yielded/agent-testing/code-executor-substitute"
import { Effect, Exit, Layer, Option, Schema, Stream, Array as Arr, String as Str } from "effect"
import { LanguageModel } from "effect/ai"
import type { Prompt, Response } from "effect/ai"
import * as AiModel from "effect/ai/Model"
import { assert, describe, it } from "vitest"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import { noRepositoryWarmup } from "../../test/chat/tool-executor"
import { layerLlm, type ResolvedModel } from "../platform/Llm"
import { prReviewSessionId, type ChatTurnOrigin } from "@maple/domain/chat-session"
import { asProgram, CODE_MODE_TOOLS, RUN_CODE } from "./code-mode"
import { makeChildFindings } from "./review/child-findings"
import { makeReviewLedger } from "./review/ledger"
import { AGENTS, sessionOf } from "./agents"
import { mapleToolCatalog } from "../mcp/tools/registry"
import { MUTATING_TOOL_NAMES } from "./permissions"
import type { ChatTurnEvent } from "./events"
import { runChatTurn, type SettledChild } from "./run"
import { diagnosisCompletion } from "./investigation"
import { reviewCompletion } from "./review/completion"
import { makeRunUsage } from "./usage"
import type { TenantContext } from "@maple/domain/http"

const TENANT: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const INVESTIGATION = `${TENANT.orgId}:inv-0199a4d1-9f3c-7c8e-b2a1-3f5e7d9c1b40`
const USAGE = { inputTokens: { total: 1, uncached: 1 }, outputTokens: { total: 1, text: 1 } }

const callTool = (name: string, params: unknown): ReadonlyArray<Response.StreamPartEncoded> => [
	{ type: "tool-call", id: `call-${name}`, name, params },
	{ type: "finish", reason: "tool-calls", usage: USAGE },
]

const answer = (text: string): ReadonlyArray<Response.StreamPartEncoded> => [
	{ type: "text-start", id: "text-1" },
	{ type: "text-delta", id: "text-1", delta: text },
	{ type: "text-end", id: "text-1" },
	{ type: "finish", reason: "stop", usage: USAGE },
]

/** A model that plays `script` one response per call, recording each call's prompt and tool names. */
const scriptedModel = (script: ReadonlyArray<ReadonlyArray<Response.StreamPartEncoded>>) => {
	const prompts: Array<Prompt.Prompt> = []
	const offered: Array<ReadonlyArray<string>> = []
	const respond = (options: LanguageModel.ProviderOptions) => {
		prompts.push(options.prompt)
		offered.push(Arr.map(options.tools, (tool) => tool.name))
		return script[prompts.length - 1] ?? answer("(script ran out)")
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
	return { model, prompts, offered }
}

/** Answers every tool with `<name> ran`, recording the names it was asked for. */
const recordingExecutor = () => {
	const dispatched: Array<string> = []
	const executor: McpToolExecutorApi = {
		...noRepositoryWarmup,
		execute: (_tenant, name) =>
			Effect.sync(() => {
				dispatched.push(name)
				return { content: [{ type: "text" as const, text: `${name} ran` }] }
			}),
	}
	return { executor, dispatched }
}

const llmClients = layerLlm({})

const run = (input: {
	readonly sessionId: string
	readonly origin: ChatTurnOrigin
	readonly model: ResolvedModel
	readonly executor: McpToolExecutorApi
	readonly withCode?: boolean
	readonly append?: (event: ChatTurnEvent) => void
}) =>
	Effect.runPromiseExit(
		runChatTurn({
			sessionId: input.sessionId,
			messageId: "msg-1",
			tenant: TENANT,
			origin: input.origin,
			toolExecutor: input.executor,
			model: input.model,
			...(sessionOf(input.sessionId).row?.kind === "investigate"
				? { completion: diagnosisCompletion(input.origin, () => Effect.void) }
				: undefined),
			...(input.withCode === false ? undefined : { codeExecutor: inProcessCodeExecutorLayer }),
			text: "Investigate.",
			history: [],
			usage: makeRunUsage(),
			holdsTurn: () => true,
			append: input.append ?? (() => {}),
		}).pipe(Effect.provide(llmClients)),
	)

const toolResults = (prompt: Prompt.Prompt) =>
	Arr.flatMap(prompt.content, (message) => (message.role === "tool" ? message.content : []))

describe("run_code", () => {
	it("runs a program's batched reads through the Maple tools in one model turn", async () => {
		const { model, prompts } = scriptedModel([
			callTool(RUN_CODE, {
				code: "async () => { const [a, b] = await Promise.all([maple.list_services({}), maple.find_errors({})]); return [a, b] }",
			}),
			callTool("submit_diagnosis", { summary: "s", evidence: "p99 tripled" }),
		])
		const { executor, dispatched } = recordingExecutor()

		const exit = await run({ sessionId: INVESTIGATION, origin: { kind: "autonomous" }, model, executor })

		assert.isTrue(Exit.isSuccess(exit) && exit.value.submitted, `run failed: ${String(exit)}`)
		assert.sameMembers(dispatched, ["list_services", "find_errors"])
		const result = Option.getOrUndefined(
			Arr.findFirst(
				toolResults(Arr.getUnsafe(prompts, 1)),
				(part) => part.type === "tool-result" && part.name === RUN_CODE,
			),
		)
		assert.include(JSON.stringify(result), "list_services ran")
		assert.include(JSON.stringify(result), "find_errors ran")
	})

	it("shows the reader each read a program made, with its UI payload, before the program's result", async () => {
		const { model } = scriptedModel([
			callTool(RUN_CODE, { code: "async () => (await maple.list_services({})).length" }),
			answer("Done."),
		])
		const executor: McpToolExecutorApi = {
			...noRepositoryWarmup,
			execute: () =>
				Effect.succeed({
					content: [{ type: "text" as const, text: "## Services" }],
					structuredContent: { services: [] },
				}),
		}
		const events: Array<ChatTurnEvent> = []

		await run({
			sessionId: INVESTIGATION,
			origin: { kind: "app" },
			model,
			executor,
			append: (event) => events.push(event),
		})

		const calls = Arr.flatMap(events, (event) =>
			event.type === "tool-call" || event.type === "tool-result"
				? [`${event.type} ${event.callId}`]
				: [],
		)
		assert.deepStrictEqual(calls, [
			`tool-call call-${RUN_CODE}`,
			`tool-call call-${RUN_CODE}#0`,
			`tool-result call-${RUN_CODE}#0`,
			`tool-result call-${RUN_CODE}`,
		])
		const read = Option.getOrUndefined(
			Arr.findFirst(
				events,
				(event) => event.type === "tool-call" && event.callId === `call-${RUN_CODE}#0`,
			),
		)
		assert.deepInclude(read, { name: "list_services", input: {} })
		const result = Option.getOrUndefined(
			Arr.findFirst(
				events,
				(event) => event.type === "tool-result" && event.callId === `call-${RUN_CODE}#0`,
			),
		)
		assert.deepInclude(result, {
			output: {
				text: "## Services",
				ui: { __maple_ui: true, tool: "list_services", data: { services: [] } },
			},
		})
	})

	it("cannot reach a mutating or submit tool, even where the turn may propose one", async () => {
		const { model, prompts } = scriptedModel([
			callTool(RUN_CODE, {
				code: "async () => [typeof maple.create_dashboard, typeof maple.submit_diagnosis, typeof maple.list_services]",
			}),
			answer("Done."),
		])
		const { executor, dispatched } = recordingExecutor()

		// An attended follow-up runs the default ruleset, where writes are proposals.
		const exit = await run({ sessionId: INVESTIGATION, origin: { kind: "app" }, model, executor })

		assert.isTrue(Exit.isSuccess(exit), `run failed: ${String(exit)}`)
		assert.deepEqual(dispatched, [])
		const result = Option.getOrUndefined(
			Arr.findFirst(
				toolResults(Arr.getUnsafe(prompts, 1)),
				(part) => part.type === "tool-result" && part.name === RUN_CODE,
			),
		)
		assert.include(JSON.stringify(result), '["undefined","undefined","function"]')
	})

	it("counts a program's diff reads toward the review's coverage", async () => {
		const observed: Array<string> = []
		const filed: Array<unknown> = []
		const { model } = scriptedModel([
			callTool(RUN_CODE, {
				code: 'async () => (await maple.pr_file_diff({ repository: "o/r", number: 1, paths: ["src/a.ts"] })).length',
			}),
			callTool("submit_review", { verdict: "clean", summary: "Adds a retry." }),
		])
		const exit = await Effect.runPromiseExit(
			runChatTurn({
				sessionId: prReviewSessionId(TENANT.orgId, "7f1d3c2e-9a4b-4c8d-8e2f-1a2b3c4d5e6f"),
				messageId: "msg-1",
				tenant: TENANT,
				origin: { kind: "autonomous" },
				toolExecutor: recordingExecutor().executor,
				model,
				completion: reviewCompletion(
					{ kind: "autonomous" },
					{
						coverage: {
							observe: (tool) => observed.push(tool),
							unread: () => [],
							wholeDiff: () => true,
							progress: () => ({ due: [], read: [] }),
						},
						ledger: makeReviewLedger(),
						childFindings: makeChildFindings(),
					},
					(request) => Effect.sync(() => filed.push(request)),
				),
				codeExecutor: inProcessCodeExecutorLayer,
				text: "Review pull request #1.",
				history: [],
				usage: makeRunUsage(),
				holdsTurn: () => true,
				append: () => {},
			}).pipe(Effect.provide(llmClients)),
		)

		assert.isTrue(Exit.isSuccess(exit) && exit.value.submitted, `run failed: ${String(exit)}`)
		assert.include(observed, "pr_file_diff")
		assert.lengthOf(filed, 1)
	})

	it("refuses a call to a tool outside the namespace without dispatching it", async () => {
		const { model, prompts } = scriptedModel([
			callTool(RUN_CODE, { code: 'async () => maple.create_dashboard({ title: "x" })' }),
			answer("Done."),
		])
		const { executor, dispatched } = recordingExecutor()

		const exit = await run({ sessionId: INVESTIGATION, origin: { kind: "app" }, model, executor })

		assert.isTrue(Exit.isSuccess(exit), `run failed: ${String(exit)}`)
		assert.deepEqual(dispatched, [])
		const result = Option.getOrUndefined(
			Arr.findFirst(
				toolResults(Arr.getUnsafe(prompts, 1)),
				(part) => part.type === "tool-result" && part.name === RUN_CODE,
			),
		)
		assert.isTrue(result?.type === "tool-result" && result.isFailure)
	})

	it("spends the run's tool budget on a program's calls", async () => {
		const { model } = scriptedModel([
			callTool(RUN_CODE, {
				code: "async () => { const out = []; for (const _ of [1, 2, 3, 4, 5, 6]) out.push(await maple.list_services({})); return out }",
			}),
			answer("Done."),
		])
		const { executor, dispatched } = recordingExecutor()

		const exit = await Effect.runPromiseExit(
			runChatTurn({
				sessionId: INVESTIGATION,
				messageId: "msg-1",
				tenant: TENANT,
				origin: { kind: "app" },
				toolExecutor: executor,
				model,
				completion: diagnosisCompletion({ kind: "app" }, () => Effect.void),
				agent: { ...AGENTS.investigate, budget: { ...AGENTS.investigate.budget, maxToolCalls: 3 } },
				codeExecutor: inProcessCodeExecutorLayer,
				text: "Investigate.",
				history: [],
				usage: makeRunUsage(),
				holdsTurn: () => true,
				append: () => {},
			}).pipe(Effect.provide(llmClients)),
		)

		assert.isTrue(Exit.isSuccess(exit), `run failed: ${String(exit)}`)
		// The program's own call is one of the three, and it got to make the others.
		assert.isAtLeast(dispatched.length, 1)
		assert.isAtMost(dispatched.length, 2)
	})

	/**
	 * The engine registers `run_code` itself, so its `execute_tool` span was content-free: every
	 * failed program fell into one failure group with no arguments and no result.
	 */
	const programSpan = async (code: string, executor: McpToolExecutorApi) => {
		const { model } = scriptedModel([callTool(RUN_CODE, { code }), answer("Done.")])
		const { spans, tracer } = makeRecordingTracer()
		const exit = await Effect.runPromiseExit(
			runChatTurn({
				sessionId: INVESTIGATION,
				messageId: "msg-1",
				tenant: TENANT,
				origin: { kind: "app" },
				toolExecutor: executor,
				model,
				completion: diagnosisCompletion({ kind: "app" }, () => Effect.void),
				codeExecutor: inProcessCodeExecutorLayer,
				text: "Investigate.",
				history: [],
				usage: makeRunUsage(),
				holdsTurn: () => true,
				append: () => {},
			}).pipe(Effect.provide(llmClients), Effect.withTracer(tracer)),
		)
		assert.isTrue(Exit.isSuccess(exit), `run failed: ${String(exit)}`)
		const attributes = spansNamed(spans, `execute_tool ${RUN_CODE}`)[0]?.attributes
		return {
			arguments: String(attributes?.get("gen_ai.tool.call.arguments")),
			result: String(attributes?.get("gen_ai.tool.call.result")),
		}
	}

	it("records a program and what it returned on its span", async () => {
		const span = await programSpan(
			"async () => (await maple.list_services({})).toUpperCase()",
			recordingExecutor().executor,
		)

		assert.include(span.arguments, "maple.list_services({})")
		assert.include(span.result, "LIST_SERVICES RAN")
	})

	it("records which read failed a program, and why, on its span", async () => {
		const executor: McpToolExecutorApi = {
			...noRepositoryWarmup,
			execute: (_tenant, name) =>
				Effect.succeed(
					name === "find_errors"
						? {
								isError: true,
								content: [{ type: "text" as const, text: "No such service: checkout" }],
							}
						: { content: [{ type: "text" as const, text: `${name} ran` }] },
				),
		}

		const span = await programSpan(
			'async () => { await maple.list_services({}); return maple.find_errors({ service: "checkout" }) }',
			executor,
		)

		assert.include(span.arguments, 'maple.find_errors({ service: \\"checkout\\" })')
		assert.include(span.result, "CodeProgramFailedError")
		assert.include(span.result, "No such service: checkout")
		assert.include(span.result, "maple.find_errors (call 2 of 2) failed")
		assert.notInclude(span.result, "maple.list_services")
	})

	it("keeps a program larger than the span's tool budget within it", async () => {
		const span = await programSpan(
			`async () => { /* ${Str.repeat(20_000)("x")} */ return maple.list_services({}) }`,
			recordingExecutor().executor,
		)

		assert.include(span.arguments, "async () =>")
		assert.isAtMost(span.arguments.length, 8_000)
		assert.include(span.result, "list_services ran")
	})

	// Code-only children reach their reads through run_code alone, so the grant must name them too.
	it.each([false, true])(
		"gives a review's child reviewers run_code and its guidance (code-only: %s)",
		async (codeOnly) => {
			const { model, prompts, offered } = scriptedModel([
				callTool("review_files", {
					repository: "o/r",
					number: 1,
					headSha: "abc123",
					paths: ["src/a.ts"],
				}),
				callTool(RUN_CODE, {
					code: 'async () => (await maple.pr_file_diff({ repository: "o/r", number: 1, paths: ["src/a.ts"] })).length',
				}),
				answer("NO FINDINGS"),
				callTool("submit_review", { verdict: "clean", summary: "Adds a retry." }),
			])
			const { executor, dispatched } = recordingExecutor()
			const usage = makeRunUsage()
			const children: Array<SettledChild> = []

			const exit = await Effect.runPromiseExit(
				runChatTurn({
					sessionId: prReviewSessionId(TENANT.orgId, "7f1d3c2e-9a4b-4c8d-8e2f-1a2b3c4d5e6f"),
					messageId: "msg-1",
					tenant: TENANT,
					origin: { kind: "autonomous" },
					toolExecutor: executor,
					model,
					completion: reviewCompletion(
						{ kind: "autonomous" },
						{
							coverage: {
								observe: () => {},
								unread: () => [],
								wholeDiff: () => true,
								progress: () => ({ due: [], read: [] }),
							},
							ledger: makeReviewLedger(),
							childFindings: makeChildFindings(),
						},
						() => Effect.void,
					),
					codeExecutor: inProcessCodeExecutorLayer,
					codeOnly,
					text: "Review pull request #1.",
					history: [],
					usage,
					holdsTurn: () => true,
					append: () => {},
					onChildSettled: (child) => children.push(child),
				}).pipe(Effect.provide(llmClients)),
			)

			assert.isTrue(Exit.isSuccess(exit) && exit.value.submitted, `run failed: ${String(exit)}`)
			// Model call 2 is the child's first.
			assert.include(Arr.getUnsafe(offered, 1), RUN_CODE)
			assert.strictEqual(Arr.getUnsafe(offered, 1).includes("pr_file_diff"), !codeOnly)
			assert.include(
				JSON.stringify(Arr.getUnsafe(Arr.getUnsafe(prompts, 1).content, 0)),
				"Reading with run_code",
			)
			assert.include(dispatched, "pr_file_diff")
			// The child's two model calls, counted apart from the parent's own usage.
			assert.strictEqual(usage.delegated.modelCalls, 2)
			// The child's own conversation, read back for the eval: its run_code call is in it.
			assert.lengthOf(children, 1)
			assert.include(JSON.stringify(children[0]?.history), RUN_CODE)
			// ...and billed with them: four calls of one input token each.
			assert.strictEqual(usage.input, 4)
			assert.strictEqual(
				Arr.reduce(usage.charges, 0, (sum, charge) => sum + charge.inputTokens),
				4,
			)
		},
	)

	it("withholds the direct read tools in code-only runs, keeping their schemas in run_code", async () => {
		const { model, offered } = scriptedModel([answer("Hi.")])
		await Effect.runPromiseExit(
			runChatTurn({
				sessionId: INVESTIGATION,
				messageId: "msg-1",
				tenant: TENANT,
				origin: { kind: "autonomous" },
				toolExecutor: recordingExecutor().executor,
				model,
				completion: diagnosisCompletion({ kind: "autonomous" }, () => Effect.void),
				codeExecutor: inProcessCodeExecutorLayer,
				codeOnly: true,
				text: "Investigate.",
				history: [],
				usage: makeRunUsage(),
				holdsTurn: () => true,
				append: () => {},
			}).pipe(Effect.provide(llmClients)),
		)

		const [first] = offered
		assert.isDefined(first)
		assert.include(first, RUN_CODE)
		assert.include(first, "submit_diagnosis")
		assert.notInclude(first, "list_services")
		assert.notInclude(first, "run_sql")
	})

	it("lists only registered, read-only tools", () => {
		const registered = new Set(Arr.map(mapleToolCatalog, (definition) => definition.name))
		const unknown = Arr.filter(
			[...CODE_MODE_TOOLS],
			(name) => !registered.has(name) || MUTATING_TOOL_NAMES.has(name),
		)
		assert.deepEqual(unknown, [])
	})

	it("is offered to investigations and reviews only, and only with an executor", async () => {
		const offeredTo = async (sessionId: string, withCode: boolean) => {
			const { model, offered } = scriptedModel([answer("Hi.")])
			await run({
				sessionId,
				origin: { kind: "app" },
				model,
				executor: recordingExecutor().executor,
				withCode,
			})
			return Arr.getUnsafe(offered, 0).includes(RUN_CODE)
		}

		assert.isTrue(await offeredTo(INVESTIGATION, true))
		assert.isFalse(await offeredTo(INVESTIGATION, false))
		assert.isFalse(await offeredTo(`${TENANT.orgId}:tab-1`, true))
	})
})

describe("asProgram", () => {
	it("wraps a bare body in an async arrow function", () => {
		assert.equal(
			asProgram("const a = await maple.pr_context({})\nreturn a"),
			"async () => {\nconst a = await maple.pr_context({})\nreturn a\n}",
		)
	})

	it("keeps the value of a one-expression program", () => {
		assert.equal(
			asProgram("maple.pr_context({ number: 1 })"),
			"async () => (\nmaple.pr_context({ number: 1 })\n)",
		)
		assert.equal(
			asProgram("await maple.pr_context({}) // read context"),
			"async () => (\nawait maple.pr_context({}) // read context\n)",
		)
		assert.equal(
			asProgram("/* context */ return await maple.pr_context({})"),
			"async () => {\n/* context */ return await maple.pr_context({})\n}",
		)
		assert.equal(asProgram("return 1"), "async () => {\nreturn 1\n}")
		assert.equal(asProgram("const a = 1"), "async () => {\nconst a = 1\n}")
	})

	it("keeps the value of a multi-line expression but not of a statement body", () => {
		assert.equal(
			asProgram("await maple.pr_context({\n  number: 1,\n})"),
			"async () => (\nawait maple.pr_context({\n  number: 1,\n})\n)",
		)
		assert.equal(asProgram("x = 1\nreturn x"), "async () => {\nx = 1\nreturn x\n}")
	})

	it("leaves a program in shape alone", () => {
		for (const program of [
			"async () => { return 1 }",
			"(async () => 1)",
			"() => 1",
			"async function main() { return 1 }",
		])
			assert.equal(asProgram(`  ${program}\n`), program)
	})

	it("leaves a program behind leading comments or extra parentheses alone", () => {
		for (const program of [
			"// Read context\nasync () => { return await maple.pr_context({}) }",
			"/* reads */ async () => 1",
			"((async () => 1))",
		])
			assert.equal(asProgram(program), program)
	})

	it("reads a long run of comment markers in linear time", () => {
		const started = Date.now()
		asProgram(`/*${Str.repeat(20_000)("*//*")}`)
		assert.isBelow(Date.now() - started, 1_000)
	})

	it("strips a code fence", () => {
		assert.equal(asProgram("```js\nasync () => 1\n````"), "async () => 1")
		assert.equal(asProgram("```js\nasync () => { return 1 }\n```"), "async () => { return 1 }")
		assert.equal(asProgram("```\nreturn 1\n```"), "async () => {\nreturn 1\n}")
	})
})
