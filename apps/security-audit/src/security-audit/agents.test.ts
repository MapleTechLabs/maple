import { describe, expect, it } from "vitest"
import type { AuditRole } from "@maple/security-audit"
import { liveContextLimit } from "@maple/ai-platform/budgets"
import { layerLlm, resolveSecurityAuditModel, type ResolvedModel } from "@maple/ai-platform/llm"
import { EXECUTOR_INACTIVITY_TIMEOUT_MS } from "@maple/domain/executor"
import {
	AGENT_MAX_DURATION,
	AGENT_MAX_TOOL_CALLS,
	AGENT_MAX_TURNS,
	AUDIT_MAX_LIVE_CONTEXT_TOKENS,
	makeAuditAgents,
	modelFor,
	policyFor,
} from "./agents"
import type { SourceReaderApi } from "./source"
import { AGENT_STEP } from "./workflow.run"
import { Array as Arr, Duration, Effect, Exit, Layer, Record as Rec, Stream, Option } from "effect"
import { LanguageModel } from "effect/ai"
import type { Response } from "effect/ai"
import * as AiModel from "effect/ai/Model"

const models = {
	discovery: resolveSecurityAuditModel({}, "discovery"),
	validation: resolveSecurityAuditModel({}, "validation"),
}

describe("modelFor", () => {
	it("runs both verifiers on the validation model and every other role on discovery", () => {
		const roles: ReadonlyArray<AuditRole> = [
			"recon",
			"synthesis",
			"hunter",
			"critic",
			"candidate-verifier",
			"record-verifier",
		]
		expect(Rec.fromEntries(Arr.map(roles, (role) => [role, modelFor(role, models).name]))).toEqual({
			recon: models.discovery.name,
			synthesis: models.discovery.name,
			hunter: models.discovery.name,
			critic: models.discovery.name,
			"candidate-verifier": models.validation.name,
			"record-verifier": models.validation.name,
		})
	})
})

describe("agent time limits", () => {
	const rail = Duration.toMillis(AGENT_MAX_DURATION)

	/** A step that times out first kills an agent still inside its own rail, with no answer. */
	it("lets every agent reach its rail inside its workflow step", () => {
		expect(rail + 5 * 60 * 1000).toBeLessThanOrEqual(Duration.toMillis(AGENT_STEP.timeout))
	})

	/** Recon and synthesis send the executor nothing: parallel recon, then up to two syntheses. */
	it("keeps the executor alive through recon and synthesis at the rail", () => {
		expect(3 * rail).toBeLessThan(EXECUTOR_INACTIVITY_TIMEOUT_MS)
	})

	it("sets finite turn and tool-call ceilings on audit agent policies", () => {
		const policy = policyFor(models.discovery)
		expect(policy.maxTurns).toBe(AGENT_MAX_TURNS)
		expect(policy.maxToolCalls).toBe(AGENT_MAX_TOOL_CALLS)
		expect(policy.maxTurns).toBeGreaterThan(0)
		expect(policy.maxToolCalls).toBeGreaterThan(0)
	})
})

/** A model that answers every call with `parts`, counting the calls it got. */
const scriptedModel = (name: string, parts: ReadonlyArray<Response.StreamPartEncoded>) => {
	const calls = { count: 0 }
	const model: ResolvedModel = {
		provider: "openrouter",
		content: "record",
		name,
		limits: { context: 100_000, output: 4_000 },
		layer: AiModel.make(
			"openrouter",
			name,
			Layer.effect(
				LanguageModel.LanguageModel,
				LanguageModel.make({
					generateText: () => Effect.die("audit agents stream; generateText is never called"),
					streamText: () =>
						Stream.suspend(() => {
							calls.count++
							return Stream.fromIterable(parts)
						}),
				}),
			),
		),
	}
	return { model, calls }
}

const openRouterMetadata = (cost: number, input: number, output: number) => ({
	openrouter: {
		usage: {
			prompt_tokens: input,
			completion_tokens: output,
			total_tokens: input + output,
			cost,
		},
	},
})

const answering = (
	text: string,
	costUsd?: number,
	tokens = { input: 1, output: 1 },
): ReadonlyArray<Response.StreamPartEncoded> => [
	{ type: "text-start", id: "t" },
	{ type: "text-delta", id: "t", delta: text },
	{ type: "text-end", id: "t" },
	{
		type: "finish",
		reason: "stop",
		usage: {
			inputTokens: { total: tokens.input, uncached: tokens.input },
			outputTokens: { total: tokens.output, text: tokens.output },
		},
		...Option.match(Option.fromUndefinedOr(costUsd), {
			onNone: () => undefined,
			onSome: (costUsd) => ({ metadata: openRouterMetadata(costUsd, tokens.input, tokens.output) }),
		}),
	},
]

/** A model that returns a different sequence of parts on each call. */
const scriptedSequenceModel = (
	name: string,
	turns: ReadonlyArray<ReadonlyArray<Response.StreamPartEncoded>>,
) => {
	const calls = { count: 0 }
	const model: ResolvedModel = {
		provider: "openrouter",
		content: "record",
		name,
		limits: { context: 100_000, output: 4_000 },
		layer: AiModel.make(
			"openrouter",
			name,
			Layer.effect(
				LanguageModel.LanguageModel,
				LanguageModel.make({
					generateText: () => Effect.die("audit agents stream; generateText is never called"),
					streamText: () =>
						Stream.suspend(() => {
							const turn = turns[Math.min(calls.count, turns.length - 1)] ?? []
							calls.count++
							return Stream.fromIterable(turn)
						}),
				}),
			),
		),
	}
	return { model, calls }
}

/** What OpenAI's cybersecurity filter sends back for a hunter prompt (run a64e92e2, 2026-11-11). */
const refusing: ReadonlyArray<Response.StreamPartEncoded> = [
	{ type: "error", error: "This content was flagged for possible cybersecurity risk." },
]

const noSource: SourceReaderApi = {
	readFile: () => Effect.succeed({ text: "", truncated: false }),
	grep: () => Effect.succeed({ text: "", truncated: false }),
	listFiles: () => Effect.succeed({ text: "", truncated: false }),
	log: () => Effect.succeed({ text: "", truncated: false }),
	nearby: () => Effect.succeed({ text: "", truncated: false }),
}

const runAgent = (models: Parameters<typeof makeAuditAgents>[0], role: AuditRole) =>
	Effect.runPromiseExit(
		makeAuditAgents(models, noSource).pipe(
			Effect.flatMap((agents) => agents.run({ role, agentId: `${role}-1`, prompt: "audit" })),
			Effect.provide(layerLlm({})),
		),
	)

describe("discovery fallback", () => {
	it("reruns a hunter the org's model refused on the fallback model", async () => {
		const chosen = scriptedModel("openai/gpt-6.1-sol", refusing)
		const fallback = scriptedModel("anthropic/claude-haiku-5.5", answering("no findings"))
		const verifier = scriptedModel("anthropic/claude-sonnet-5.5", answering("unused"))

		const exit = await runAgent(
			{ discovery: chosen.model, validation: verifier.model, discoveryFallback: fallback.model },
			"hunter",
		)

		expect(Exit.isSuccess(exit) && exit.value.text).toBe("no findings")
		expect(fallback.calls.count).toBe(1)
	})

	it("never moves a verifier onto the hunting fallback", async () => {
		const hunter = scriptedModel("anthropic/claude-haiku-5.5", answering("unused"))
		const verifier = scriptedModel("openai/gpt-6-luna", refusing)

		const exit = await runAgent(
			{ discovery: hunter.model, validation: verifier.model, discoveryFallback: hunter.model },
			"record-verifier",
		)

		expect(Exit.isFailure(exit)).toBe(true)
		expect(hunter.calls.count).toBe(0)
	})

	it("accumulates primary attempt spend onto the fallback result instead of discarding it", async () => {
		const primary = scriptedSequenceModel("openai/gpt-6.1-sol", [
			[
				{ type: "tool-call", id: "tc1", name: "list_files", params: { path: "." } },
				{
					type: "finish",
					reason: "tool-calls",
					usage: {
						inputTokens: { total: 1_000, uncached: 1_000 },
						outputTokens: { total: 200, text: 200 },
					},
					metadata: openRouterMetadata(0.25, 1_000, 200),
				},
			],
			refusing,
		])
		const fallback = scriptedModel(
			"anthropic/claude-haiku-5.5",
			answering("no findings", 0.1, { input: 500, output: 50 }),
		)
		const verifier = scriptedModel("anthropic/claude-sonnet-5.5", answering("unused"))

		const exit = await runAgent(
			{ discovery: primary.model, validation: verifier.model, discoveryFallback: fallback.model },
			"hunter",
		)

		expect(Exit.isSuccess(exit)).toBe(true)
		if (Exit.isSuccess(exit)) {
			expect(exit.value.text).toBe("no findings")
			expect(exit.value.usage?.inputTokens).toBe(1_500)
			expect(exit.value.usage?.outputTokens).toBe(250)
			expect(exit.value.usage?.costUsd).toBeCloseTo(0.35, 6)
		}
	})

	it("reports accrued spend through onFailureSpend when an agent fails after spending", async () => {
		const primary = scriptedSequenceModel("openai/gpt-6.1-sol", [
			[
				{ type: "tool-call", id: "tc1", name: "list_files", params: { path: "." } },
				{
					type: "finish",
					reason: "tool-calls",
					usage: {
						inputTokens: { total: 2_000, uncached: 2_000 },
						outputTokens: { total: 300, text: 300 },
					},
					metadata: openRouterMetadata(0.4, 2_000, 300),
				},
			],
			refusing,
		])
		const verifier = scriptedModel("anthropic/claude-sonnet-5.5", answering("unused"))
		const reported: Array<{ agentId: string; costUsd: number }> = []

		const exit = await Effect.runPromiseExit(
			makeAuditAgents({ discovery: primary.model, validation: verifier.model }, noSource, undefined, {
				onFailureSpend: (agentId, costUsd) =>
					Effect.sync(() => {
						reported.push({ agentId, costUsd })
					}),
			}).pipe(
				Effect.flatMap((agents) =>
					agents.run({ role: "hunter", agentId: "hunter-1", prompt: "audit" }),
				),
				Effect.provide(layerLlm({})),
			),
		)

		expect(Exit.isFailure(exit)).toBe(true)
		expect(reported).toHaveLength(1)
		expect(reported[0]?.agentId).toBe("hunter-1")
		expect(reported[0]?.costUsd).toBeCloseTo(0.4, 6)
	})
})

describe("liveContextLimit, security audit", () => {
	/** `critic-w2-post`, 2026-11-04: its first prompt alone, before it read a file. */
	const CRITIC_FIRST_PROMPT = 113_342

	it("leaves a large-ledger critic room to read source on a million-token model", () => {
		expect(liveContextLimit(1_000_000, AUDIT_MAX_LIVE_CONTEXT_TOKENS)).toBeGreaterThan(
			CRITIC_FIRST_PROMPT * 4,
		)
	})

	it("still leaves a small-window model room for its own output", () => {
		expect(liveContextLimit(128_000, AUDIT_MAX_LIVE_CONTEXT_TOKENS)).toBe(liveContextLimit(128_000))
	})
})
