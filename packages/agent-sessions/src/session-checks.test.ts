import type { AiSessionGenAiValues } from "@maple/domain/http/ai-sessions"
import { describe, expect, it } from "vitest"

import { buildSessionChecks, type SessionCheck } from "./session-checks"
import { buildSessionSummary } from "./session-summary"
import { buildSessionTurns } from "./session-turns"
import { agentSpan, llmSpan, toolSpan } from "./span-test-support"
import { Array as Arr, Option } from "effect"

const SECOND = 1000
const MINUTE = 60 * SECOND

type Spans = Parameters<typeof buildSessionTurns>[0]

function checks(spans: Spans) {
	const turns = buildSessionTurns(spans)
	return buildSessionChecks(turns, buildSessionSummary({ spans, turns }))
}

function byId(report: ReturnType<typeof checks>, id: string): SessionCheck {
	return Option.getOrThrowWith(
		Arr.findFirst(report.checks, (check) => check.id === id),
		() => new Error(`no check ${id}`),
	)
}

/** A clean opening turn, keyed by conversation id so a second turn can follow. */
function firstTurn(): Spans {
	return [
		agentSpan({ spanId: "a1", startMs: 0, durationMs: 10 * SECOND, genAi: { conversationId: "t1" } }),
		llmSpan({
			spanId: "l1",
			parentSpanId: "a1",
			startMs: SECOND,
			durationMs: SECOND,
			model: "claude-opus-5",
			genAi: {
				conversationId: "t1",
				mapleInputTokens: 1000,
				mapleOutputTokens: 100,
				responseFinishReasons: ["stop"],
			},
		}),
	]
}

describe("buildSessionChecks", () => {
	// The five-second answer for a session with nothing wrong: every check
	// passed and says what it measured, so the page reads as inspected.
	it("passes a clean session with the facts each check measured", () => {
		const report = checks([
			...firstTurn(),
			agentSpan({
				spanId: "a2",
				startMs: 5 * MINUTE,
				durationMs: 10 * SECOND,
				genAi: { conversationId: "t2" },
			}),
			toolSpan({
				spanId: "t2-read",
				parentSpanId: "a2",
				startMs: 5 * MINUTE + SECOND,
				durationMs: 2 * SECOND,
				toolName: "read_file",
				genAi: { conversationId: "t2" },
			}),
		])

		expect(report.verdict.status).toBe("clean")
		expect(report.counts.failed).toBe(0)
		expect(report.counts.warning).toBe(0)
		expect(report.headline).toBe(`cleanly — ${report.counts.passed} checks passed across 2 turns`)
		expect(Option.isNone(Arr.findFirst(report.checks, (check) => check.id === "completion"))).toBe(true)
		expect(byId(report, "context-window").headline).toBe("The prompt peaked at 1K tokens")
		expect(byId(report, "tool-timeouts").headline).toBe(
			"No tool call timed out; the slowest was `read_file` at 2s",
		)
		expect(byId(report, "tool-errors").headline).toBe("1 tool call, none failed")
		// Nothing reported cache usage, so the cache check says so rather than passing.
		expect(byId(report, "prompt-cache").status).toBe("skipped")
		// Passed and skipped rows carry no fix tag: there is nothing to fix.
		expect(
			Arr.every(report.checks, (check) => check.status !== "passed" || check.fixArea === undefined),
		).toBe(true)
	})

	// Short test conversations (DSPy peaked at 870 tokens; Claude Agent SDK on
	// Haiku 4.5 sent 1.2K–2.3K against a 4,096-token minimum) cannot be cached,
	// so reading them as misses warned "0% ... missed the cache" on every one.
	it("skips the prompt cache when no prompt could have been cached", () => {
		const call = (spanId: string, startMs: number, genAi: AiSessionGenAiValues) =>
			llmSpan({
				spanId,
				parentSpanId: "a1",
				startMs,
				durationMs: SECOND,
				genAi: { conversationId: "t1", mapleOutputTokens: 50, ...genAi },
			})
		const session = (genAi: (i: number) => AiSessionGenAiValues) =>
			checks([
				agentSpan({ spanId: "a1", startMs: 0, durationMs: MINUTE, genAi: { conversationId: "t1" } }),
				...Arr.map([0, 1, 2, 3, 4], (i) => call(`c${i}`, (i + 1) * SECOND, genAi(i))),
			])

		const short = byId(
			session((i) => ({ mapleInputTokens: 700 + 40 * i, usageCacheReadInputTokens: 0 })),
			"prompt-cache",
		)
		expect(short.status).toBe("skipped")
		expect(short.headline).toBe(
			"Only 0 model calls had a prompt long enough to cache; at least 4 are needed to judge the prompt cache.",
		)

		// Claude calls that neither wrote nor read the cache were below the
		// model's minimum (Haiku 4.5: 4,096): Claude Agent SDK, flue through
		// OpenRouter (write stamped 0), OpenRouter Broadcast (write key absent).
		for (const claude of [
			{ providerName: "anthropic", requestModel: "claude-haiku-4-5", usageCacheCreationInputTokens: 0 },
			{
				providerName: "openrouter",
				requestModel: "anthropic/claude-haiku-4.5",
				usageCacheCreationInputTokens: 0,
			},
			{ providerName: "anthropic", requestModel: "claude-sonnet-4.5" },
		]) {
			const neverWritten = byId(
				session((i) => ({
					...claude,
					mapleInputTokens: 1_227 + 200 * i,
					usageCacheReadInputTokens: 0,
				})),
				"prompt-cache",
			)
			expect(neverWritten.status).toBe("skipped")
		}

		// Per call: a session mixing uncached Claude calls with OpenAI misses is
		// judged on the OpenAI calls.
		const mixed = byId(
			session((i) =>
				i % 2 === 0
					? {
							providerName: "openai",
							requestModel: "gpt-4o-mini",
							mapleInputTokens: 2_000,
							usageCacheReadInputTokens: 0,
						}
					: {
							providerName: "openrouter",
							requestModel: "anthropic/claude-haiku-4.5",
							mapleInputTokens: 1_300,
							usageCacheReadInputTokens: 0,
							usageCacheCreationInputTokens: 0,
						},
			),
			"prompt-cache",
		)
		expect(mixed.status).toBe("skipped")
		expect(mixed.headline).toMatch(/^Only 3 model calls had a prompt long enough to cache/)

		// Long enough on OpenAI: a miss is a miss, whether or not the emitter
		// reported a write bucket (most stamp a zero one on every call).
		for (const write of [undefined, 0]) {
			const missed = byId(
				session(() => ({
					providerName: "openai",
					mapleInputTokens: 2_000,
					usageCacheReadInputTokens: 0,
					...Option.match(Option.fromUndefinedOr(write), {
						onNone: () => undefined,
						onSome: (write) => ({ usageCacheCreationInputTokens: write }),
					}),
				})),
				"prompt-cache",
			)
			expect(missed.status).toBe("warning")
			expect(missed.headline).toBe("Cache hit rate 0% over 4 calls; 4 missed the cache")
		}

		// A short opening call (a title, a router) is not the one that wrote the
		// cache: the first long call is, and it is not a miss.
		const shortFirst = byId(
			session((i) =>
				i === 0
					? { mapleInputTokens: 300, usageCacheReadInputTokens: 0 }
					: i === 1
						? { mapleInputTokens: 2_000, usageCacheReadInputTokens: 0 }
						: {
								mapleInputTokens: 1_000,
								mapleCacheReadTokens: 1_000,
								usageCacheReadInputTokens: 1_000,
							},
			),
			"prompt-cache",
		)
		expect(shortFirst.headline).toBe("Cache hit rate 50% over 3 calls")
	})

	// Strands TS writes its finish reasons camelCase (`maxTokens`), which the
	// lowercased match against `max_tokens` never caught.
	it("reads a cut-off reply whatever the finish reason's spelling", () => {
		for (const reason of ["maxTokens", "MAX_TOKENS", "max_tokens"]) {
			const report = checks([
				agentSpan({ spanId: "a1", startMs: 0, durationMs: 10 * SECOND }),
				llmSpan({
					spanId: "l1",
					parentSpanId: "a1",
					startMs: SECOND,
					durationMs: SECOND,
					genAi: { requestMaxTokens: 600, responseFinishReasons: [reason] },
				}),
			])
			const replyLength = byId(report, "reply-length")
			expect.soft(replyLength.status).toBe("warning")
			expect
				.soft(replyLength.headline)
				.toMatch(/^1 reply hit the output token limit \(max_tokens 600\)/)
		}

		// The one rule behind red and amber, pinned per kind: a class that needs a
		// fix stays red when survived; everything else survived is amber.
		// keeps a survived context overflow red and a survived provider error amber
		const survived = (spanId: string, statusMessage: string, errorType: string) => [
			...firstTurn(),
			agentSpan({
				spanId: "a2",
				startMs: 5 * MINUTE,
				durationMs: 10 * SECOND,
				genAi: { conversationId: "t2" },
			}),
			llmSpan({
				spanId,
				parentSpanId: "a2",
				startMs: 5 * MINUTE + SECOND,
				durationMs: SECOND,
				model: "claude-opus-5",
				statusCode: "Error",
				statusMessage,
				genAi: { conversationId: "t2", errorType, mapleInputTokens: 5000, mapleOutputTokens: 0 },
			}),
			llmSpan({
				spanId: `${spanId}-again`,
				parentSpanId: "a2",
				startMs: 5 * MINUTE + 3 * SECOND,
				durationMs: SECOND,
				model: "claude-opus-5",
				genAi: { conversationId: "t2", mapleInputTokens: 1200, mapleOutputTokens: 80 },
			}),
		]

		const overflow = checks(survived("l-ctx", "prompt is too long", "context_length_exceeded"))
		expect.soft(overflow.verdict.status).toBe("attention")
		expect.soft(byId(overflow, "context-window").status).toBe("failed")
		expect.soft(byId(overflow, "context-window").headline).toMatch(/; the session carried on$/)
		expect.soft(overflow.headline).toBe("but 1 check failed")

		const provider = checks(survived("l-prov", "upstream unavailable", "provider_error"))
		expect.soft(byId(provider, "provider").status).toBe("warning")
		expect
			.soft(byId(provider, "provider").headline)
			.toBe("1 model call failed at the provider on turn 2; the session carried on")
		expect.soft(provider.headline).toBe("with 1 warning")

		// a model call another check names is not called answered first time
		expect.soft(byId(overflow, "provider").headline).toBe("No other model call failed at the provider")

		// a tool's own rate limit is not a model call's
		const limitedTool = checks([
			...firstTurn(),
			agentSpan({
				spanId: "a2",
				startMs: 5 * MINUTE,
				durationMs: 10 * SECOND,
				genAi: { conversationId: "t2" },
			}),
			toolSpan({
				spanId: "t2-search",
				parentSpanId: "a2",
				startMs: 5 * MINUTE + SECOND,
				durationMs: SECOND,
				toolName: "web_search",
				statusCode: "Error",
				statusMessage: "429 Too Many Requests",
				genAi: { conversationId: "t2", errorType: "tool_error" },
			}),
		])
		expect
			.soft(byId(limitedTool, "rate-limits").headline)
			.toMatch(/^1 `web_search` call was rate-limited on/)
		expect.soft(byId(limitedTool, "provider").headline).toMatch(/answered first time$/)

		// names the tool that killed the final turn, in the verdict and in its own row
		const report = checks([
			...firstTurn(),
			agentSpan({
				spanId: "a2",
				startMs: 5 * MINUTE,
				durationMs: 10 * SECOND,
				statusCode: "Error",
				statusMessage: "Agent run failed",
				genAi: { conversationId: "t2" },
			}),
			toolSpan({
				spanId: "t2-fetch",
				parentSpanId: "a2",
				startMs: 5 * MINUTE + SECOND,
				durationMs: 8 * SECOND,
				toolName: "fetch_docs",
				statusCode: "Error",
				statusMessage: "deadline exceeded after 8s",
				genAi: { conversationId: "t2", errorType: "tool_error" },
			}),
		])

		expect.soft(report.verdict.status).toBe("failed")
		expect.soft(report.headline).toBe("the final turn died on `fetch_docs` timing out")
		expect.soft(Arr.getUnsafe(report.checks, 0).id).toBe("tool-timeouts")
		expect
			.soft(Arr.getUnsafe(report.checks, 0).headline)
			.toBe("`fetch_docs` timed out once on turn 2 (final): deadline exceeded after 8s")
		expect.soft(Arr.getUnsafe(report.checks, 0).fixArea).toBe("tool")
	})
})
