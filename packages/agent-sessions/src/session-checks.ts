// The Overview's checklist: every check the page runs over a session, each
// with a status, a plain-English headline and — when something was found —
// what to do about it.
//
// The findings (`session-findings.ts`) are the evidence: rows in the
// instrumentation's own vocabulary, each anchored to a span. A check is the
// reading of them a customer can act on — "2 model calls were rate-limited on
// turn 14; the session carried on" rather than `rate_limit ×2`. Every check
// has a passed state that carries the fact it measured, so a clean session
// reads as inspected rather than empty, and a check the instrumentation cannot
// support says what to capture instead of passing silently.

import type { AiSessionSpan } from "@maple/domain/http/ai-sessions"

import { formatNumber, formatSessionDuration } from "@maple/domain/format"
import {
	buildSessionFindings,
	type SessionFinding,
	type SessionFindingKind,
	type SessionFindingsReport,
	type SessionVerdict,
} from "./session-findings"
import {
	sessionLlmCalls,
	spanTokenBuckets,
	type SessionFailureKind,
	type SessionSummary,
	type SessionTokenReporting,
} from "./session-summary"
import {
	finalTurnIndex,
	isCountedToolCall,
	isLlmCall,
	spanModel,
	spanStartMs,
	type SessionTurn,
	type TurnAnchorKind,
} from "./session-turns"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { replaceWith } from "@maple/strings"

/** Below this share of the prompt served from cache, across the calls after
 *  the first, the prefix is not being reused. */
const CACHE_HIT_MIN_RATE = 0.5
/** Fewer calls than this say nothing about the cache either way. */
const CACHE_MIN_CALLS = 3
/** The smallest prompt OpenAI, Anthropic or Gemini will cache: a shorter one
 *  cannot hit the cache, so missing it says nothing about the prefix. */
const CACHE_MIN_PROMPT_TOKENS = 1024
/** The largest Claude minimum (Haiku 4.5, Opus 4.5). Anthropic writes as soon
 *  as a prompt qualifies, so a Claude call that neither wrote nor read the
 *  cache under it may just have been too short; one above it missed. Only
 *  Claude's zero says this: other providers stamp a zero write on every call. */
const CLAUDE_CACHE_MIN_PROMPT_TOKENS = 4096
/** A headline names this many findings before it counts the rest. */
const HEADLINE_MAX_CLAUSES = 3

export type SessionCheckStatus = "failed" | "warning" | "passed" | "skipped"

/** What a fix would touch — the tag a reader filters on for what they own. */
export type SessionFixArea = "prompt" | "tool" | "integration" | "model" | "provider" | "instrumentation"

export interface SessionCheck {
	readonly id: string
	/** Plain English: `Context window`, `Tool arguments`. */
	readonly name: string
	/**
	 * `failed`: it ended the run, or it is a class that needs a fix whether or
	 * not the run survived it. `warning`: survived, or wasteful. `passed`:
	 * checked, nothing found. `skipped`: the instrumentation did not carry the
	 * signal.
	 */
	readonly status: SessionCheckStatus
	/** One sentence with the numbers in it, whatever the status. Identifiers —
	 *  tool names, fields — are spelled in backticks. */
	readonly headline: string
	/** What to do, as an imperative; only when something was found. */
	readonly action: string | undefined
	readonly fixArea: SessionFixArea | undefined
	/** The rows that are this check's evidence, each opening its span. */
	readonly findings: readonly SessionFinding[]
}

/**
 * Whether a signal was there to read. `absent` is not a gap: a session that
 * called no tool has no tool payloads to capture, and saying it failed to
 * capture them would send someone to fix instrumentation that is fine.
 */
export type SessionCoverageSignal = "captured" | "missing" | "absent"

/** What the instrumentation gave the checks to work with: why a check was
 *  skipped, and what capturing more would unlock. */
export interface SessionCoverage {
	/** Some model call recorded its messages. */
	readonly messages: SessionCoverageSignal
	/** Some tool call recorded its arguments or its result. */
	readonly toolPayloads: SessionCoverageSignal
	/** `absent` when there was no model call to report usage. */
	readonly usage: SessionTokenReporting | "absent"
	readonly cost: SessionCoverageSignal
	readonly turns: TurnAnchorKind | undefined
}

export interface SessionChecksReport {
	readonly verdict: SessionVerdict
	/**
	 * What follows the verdict word: `the final turn died on the context
	 * window` after "Failed —", `with 2 warnings` or `cleanly — 12 checks
	 * passed across 21 turns` after "Completed". The outcome is not a check of
	 * its own: the check for whatever ended the run carries the evidence and
	 * the action, and this line names it.
	 */
	readonly headline: string
	readonly counts: Readonly<Record<SessionCheckStatus, number>>
	/** Failed first — the one that ended the run leading — then warnings,
	 *  passed, skipped; within a status, in the order the checks are defined,
	 *  so related rows sit together. */
	readonly checks: readonly SessionCheck[]
	readonly coverage: SessionCoverage
}

const STATUS_RANK = { failed: 0, warning: 1, passed: 2, skipped: 3 } satisfies Record<
	SessionCheckStatus,
	number
>

export function buildSessionChecks(
	turns: readonly SessionTurn[],
	summary: SessionSummary,
	report: SessionFindingsReport = buildSessionFindings(turns, summary),
): SessionChecksReport {
	// Turns may interleave in time (a fan-out stamps one conversation id per
	// lane), so "first call" and "last call" need the spans in start order.
	const spans = Arr.flatMap(turns, (turn) => turn.spans).sort((a, b) =>
		Num.subtract(spanStartMs(a), spanStartMs(b)),
	)
	const llmCalls = Arr.filter(spans, isLlmCall)
	const coverage = readCoverage(spans, summary, turns)

	const byKind = new Map<SessionFindingKind, SessionFinding[]>()
	for (const finding of report.findings) {
		const list = byKind.get(finding.kind) ?? []
		list.push(finding)
		byKind.set(finding.kind, list)
	}
	const of = (kind: SessionFindingKind): readonly SessionFinding[] => byKind.get(kind) ?? []
	const errors = of("error")

	const checks = [
		...completionCheck(of("incomplete")),
		agentLimitCheck(of("agentLimit"), turns),
		contextWindowCheck(of("contextExceeded"), llmCalls),
		rateLimitCheck(of("rateLimited")),
		providerCheck(
			of("providerError"),
			of("providerRetry"),
			[
				...Arr.filter(of("rateLimited"), (finding) => finding.tool === undefined),
				...of("contextExceeded"),
			],
			summary.work.llmCalls,
		),
		refusalCheck(of("refusal")),
		replyLengthCheck(of("truncation"), llmCalls),
		structuredOutputCheck(of("invalidOutput")),
		toolAvailabilityCheck(of("toolUnavailable"), summary),
		toolTimeoutCheck(of("toolTimeout"), summary),
		toolArgumentsCheck(of("toolArguments"), summary),
		toolErrorCheck(
			Arr.filter(errors, (finding) => finding.tool !== undefined),
			summary,
		),
		...otherErrorsCheck(Arr.filter(errors, (finding) => finding.tool === undefined)),
		stallCheck(of("stall")),
		promptCacheCheck(cacheObservations(spans)),
	].sort((a, b) => {
		const byStatus = Num.subtract(STATUS_RANK[a.status], STATUS_RANK[b.status])
		if (byStatus !== 0) return byStatus
		// The check that ended the run leads: it is what the headline names.
		return Num.subtract(Number(endedTheRun(b.findings)), Number(endedTheRun(a.findings)))
	})

	const counts = { failed: 0, warning: 0, passed: 0, skipped: 0 }
	for (const check of checks) counts[check.status] = Num.increment(counts[check.status])

	return {
		verdict: report.verdict,
		headline: reportHeadline(report, turns, counts),
		counts,
		checks,
		coverage,
	}
}

/** A failed session is named by what killed it; one that completed is
 *  summarised by what the checks found, and by how much they looked at. */
function reportHeadline(
	report: SessionFindingsReport,
	turns: readonly SessionTurn[],
	counts: Readonly<Record<SessionCheckStatus, number>>,
): string {
	const word = turns[0]?.anchorKind === "trace" ? "segment" : "turn"
	if (report.verdict.status === "failed") {
		const cause = Arr.findFirst(report.findings, (finding) => finding.terminal)
		return `the final ${word} ${Option.match(cause, {
			onNone: () => "did not close cleanly",
			onSome: causeText,
		})}`
	}
	// A fan-out whose sub-agents failed has not completed the way its verdict word
	// suggests: the runs that did the work are what the headline names.
	const final = turns[finalTurnIndex(turns)]
	const subRuns =
		final === undefined
			? []
			: Arr.filter(
					turns,
					(turn) =>
						turn !== final &&
						turn.anchorKind === "agent-root" &&
						turn.startMs >= final.startMs &&
						turn.startMs <= final.endMs,
				)
	const failedSubRuns = Arr.filter(subRuns, (turn) => turn.failed).length
	if (failedSubRuns > 0) {
		const which =
			failedSubRuns === subRuns.length
				? failedSubRuns === 1
					? "its sub-agent run"
					: `all ${plural(failedSubRuns, "sub-agent run")}`
				: `${failedSubRuns} of ${plural(subRuns.length, "sub-agent run")}`
		return `but ${which} failed`
	}
	if (counts.failed > 0) return `but ${plural(counts.failed, "check")} failed`
	if (counts.warning > 0) return `with ${plural(counts.warning, "warning")}`
	return `cleanly — ${plural(counts.passed, "check")} passed across ${plural(turns.length, word)}`
}

function readCoverage(
	spans: readonly AiSessionSpan[],
	summary: SessionSummary,
	turns: readonly SessionTurn[],
): SessionCoverage {
	const llmCalls = Arr.filter(spans, isLlmCall)
	const toolCalls = Arr.filter(spans, isCountedToolCall)
	// JSON-decoded payloads: an emitter that wrote `null` lands as `null`,
	// not as a missing key, and recorded nothing.
	const recorded = (
		span: AiSessionSpan,
		keys: readonly ("inputMessages" | "outputMessages" | "toolCallArguments" | "toolCallResult")[],
	) => Arr.some(keys, (key) => (span.genAi[key] ?? undefined) !== undefined)
	const signal = (population: readonly AiSessionSpan[], captured: boolean): SessionCoverageSignal =>
		population.length === 0 ? "absent" : captured ? "captured" : "missing"
	return {
		messages: signal(
			llmCalls,
			Arr.some(llmCalls, (span) => recorded(span, ["inputMessages", "outputMessages"])),
		),
		toolPayloads: signal(
			toolCalls,
			Arr.some(toolCalls, (span) => recorded(span, ["toolCallArguments", "toolCallResult"])),
		),
		usage: llmCalls.length === 0 ? "absent" : summary.tokenReporting,
		cost: signal(llmCalls, summary.cost !== undefined),
		turns: turns[0]?.anchorKind,
	}
}

interface CheckIdentity {
	readonly id: string
	readonly name: string
	readonly fixArea: SessionFixArea | undefined
}

const check = (
	identity: CheckIdentity,
	status: SessionCheckStatus,
	headline: string,
	action?: string,
	findings: readonly SessionFinding[] = [],
): SessionCheck => ({
	...identity,
	status,
	headline,
	action,
	fixArea: status === "passed" || status === "skipped" ? undefined : identity.fixArea,
	findings,
})

/** The findings' own severity decides: a red row ended the run or names a
 *  class that needs a fix regardless; an amber one was survived. */
const foundStatus = (findings: readonly SessionFinding[]): "failed" | "warning" =>
	Arr.some(findings, (finding) => finding.severity === "failure") ? "failed" : "warning"

const endedTheRun = (findings: readonly SessionFinding[]): boolean =>
	Arr.some(findings, (finding) => finding.terminal)

/** A run that ended without the completion its agent demanded: present only
 *  when it happened, since most agents demand no such thing. */
function completionCheck(incomplete: readonly SessionFinding[]): SessionCheck[] {
	const unfinished = incomplete[0]
	if (unfinished === undefined) return []
	const identity: CheckIdentity = { id: "completion", name: "Completion", fixArea: "prompt" }
	return [
		check(
			identity,
			foundStatus(incomplete),
			// Ending without the completion tool is how the run ended; it did not
			// carry on past it, so the survived clause would mislead here.
			`A run ${unfinished.detail ?? "ended without calling its completion tool"} on ${where(unfinished)}`,
			"Give the agent a stop condition, or a larger turn budget; it ended without its completion tool.",
			incomplete,
		),
	]
}

/** How the final turn ended, per failure kind: `died on the context window`,
 *  `ended without calling \`submit_plan\``. Only a failure event can be the
 *  terminal finding, so the table covers exactly the failure kinds. */
const CAUSE_TEXT = {
	contextExceeded: () => "died on the context window",
	rateLimited: () => "died on a rate limit",
	providerError: () => "died on a provider error",
	refusal: () => "ended on a refusal",
	invalidOutput: () => "died on a reply that did not match its schema",
	incomplete: (finding) => finding.detail ?? "ended without calling its completion tool",
	agentLimit: (finding) => `was stopped on its ${limitName(finding)}`,
	toolUnavailable: (finding) => `died with ${toolName(finding)} unable to run`,
	toolTimeout: (finding) => `died on ${toolName(finding)} timing out`,
	toolArguments: (finding) => `died on ${toolName(finding)} rejecting its arguments`,
	error: (finding) =>
		finding.tool === undefined ? `died on \`${finding.label}\`` : `died on ${toolName(finding)} failing`,
} satisfies Record<SessionFailureKind, (finding: SessionFinding) => string>

const isFailureKind = (kind: SessionFindingKind): kind is SessionFailureKind => kind in CAUSE_TEXT

function causeText(finding: SessionFinding): string {
	return isFailureKind(finding.kind) ? CAUSE_TEXT[finding.kind](finding) : "did not close cleanly"
}

/** `duration limit`, from an `agent_limit · duration limit` label. */
const limitName = (finding: SessionFinding): string => Str.replace(/^agent_limit · /, "")(finding.label)

/** Agent runs the framework stopped on a budget. A sub-agent stopped this way
 *  returns nothing to its parent, so its work is lost even when the session
 *  carried on. */
function agentLimitCheck(findings: readonly SessionFinding[], turns: readonly SessionTurn[]): SessionCheck {
	const identity: CheckIdentity = { id: "agent-limits", name: "Agent limits", fixArea: "prompt" }
	if (findings.length === 0) {
		const runs = Arr.filter(turns, (turn) => turn.anchorKind === "agent-root").length
		return check(
			identity,
			"passed",
			runs > 1
				? `None of the ${plural(runs, "agent run")} was stopped on a limit`
				: "No agent run was stopped on a limit",
		)
	}
	const n = total(findings)
	return check(
		identity,
		foundStatus(findings),
		`${plural(n, "agent run")} ${n === 1 ? "was" : "were"} stopped on a limit: ${clauses(
			findings,
			(finding) =>
				`${limitName(finding)} ${times(finding.count)} on ${where(finding)}${detailText(finding)}`,
		)}${endedTheRun(findings) ? "" : "; whatever those runs had found was lost"}`,
		"Raise the limit, or give each run less to do: split the work, or tell the agent to stop and report before the limit.",
		findings,
	)
}

function contextWindowCheck(
	findings: readonly SessionFinding[],
	llmCalls: readonly AiSessionSpan[],
): SessionCheck {
	const identity: CheckIdentity = { id: "context-window", name: "Context window", fixArea: "prompt" }
	const found = findings[0]
	if (found !== undefined) {
		// The growth that matters is the one that ended in the overflow — up to
		// and including the call that overflowed, not what the session did
		// after it recovered. The row links the deepest span; the group's own
		// time is its first member's, which may be a wrapper that started
		// before that call.
		const untilMs = Option.match(
			Arr.findFirst(llmCalls, (span) => span.spanId === found.spanId),
			{ onNone: () => found.atMs, onSome: spanStartMs },
		)
		const sizes = promptSizes(Arr.filter(llmCalls, (span) => spanStartMs(span) <= untilMs))
		const first = sizes[0]
		const last = sizes[Num.decrement(sizes.length)]
		const growth =
			first !== undefined && last !== undefined && sizes.length > 1 && last > first
				? `; the prompt grew ${formatNumber(first)} → ${formatNumber(last)} tokens over the session`
				: ""
		return check(
			identity,
			foundStatus(findings),
			`The prompt outgrew the model's context window on ${where(found)}${growth}${carriedOn(findings)}`,
			"Compact or summarise the history before it nears the limit, or split the task across sessions.",
			findings,
		)
	}
	const sizes = promptSizes(llmCalls)
	if (sizes.length === 0) {
		return check(
			identity,
			"skipped",
			"No model call reported token usage, so prompt size could not be checked.",
		)
	}
	const peak = Arr.reduce(sizes, 0, (max, size) => (size > max ? size : max))
	return check(identity, "passed", `The prompt peaked at ${formatNumber(peak)} tokens`)
}

/** Each model call's prompt, in start order: what the model had in front of
 *  it — uncached input plus both cache buckets. */
function promptSizes(llmCalls: readonly AiSessionSpan[]): readonly number[] {
	return Arr.filter(
		Arr.map(
			Arr.filter(Arr.map(llmCalls, spanTokenBuckets), (buckets) => buckets !== undefined),
			(buckets) => Num.sum(Num.sum(buckets.input, buckets.cacheRead), buckets.cacheWrite),
		),
		(size) => size > 0,
	)
}

function rateLimitCheck(findings: readonly SessionFinding[]): SessionCheck {
	const identity: CheckIdentity = { id: "rate-limits", name: "Rate limits", fixArea: "provider" }
	const found = findings[0]
	if (found === undefined) return check(identity, "passed", "No model call was rate-limited")
	const models = Arr.filter(findings, (finding) => finding.tool === undefined)
	const tools = Arr.filter(findings, (finding) => finding.tool !== undefined)
	const limited = (n: number, noun: string) => `${plural(n, noun)} ${n === 1 ? "was" : "were"} rate-limited`
	const [firstModel] = models
	const parts = [
		...(firstModel === undefined
			? []
			: [`${limited(total(models), "model call")} on ${where(firstModel)}`]),
		...(tools.length === 0
			? []
			: [
					clauses(
						tools,
						(finding) =>
							`${limited(finding.count, `${toolName(finding)} call`)} on ${where(finding)}`,
					),
				]),
	]
	return check(
		identity,
		foundStatus(findings),
		`${Arr.join(parts, "; ")}${carriedOn(findings)}`,
		"Add jittered backoff, or spread the load across API keys.",
		findings,
	)
}

function providerCheck(
	failures: readonly SessionFinding[],
	retries: readonly SessionFinding[],
	/** Model calls that failed for a reason another check names. */
	named: readonly SessionFinding[],
	llmCalls: number,
): SessionCheck {
	const identity: CheckIdentity = { id: "provider", name: "Provider errors", fixArea: "provider" }
	const findings = [...failures, ...retries]
	if (findings.length === 0) {
		return check(
			identity,
			"passed",
			llmCalls === 0
				? "No model calls"
				: named.length > 0
					? "No other model call failed at the provider"
					: llmCalls === 1
						? "The one model call was answered first time"
						: `All ${plural(llmCalls, "model call")} were answered first time`,
		)
	}
	const [firstFailure] = failures
	const parts = [
		...(firstFailure !== undefined
			? [`${plural(total(failures), "model call")} failed at the provider on ${where(firstFailure)}`]
			: []),
		...Arr.map(
			retries,
			(retry) => `retried at the gateway: ${retry.detail ?? `${retry.count} attempts`}`,
		),
	]
	return check(
		identity,
		failures.length > 0 ? foundStatus(failures) : "warning",
		`${Arr.join(parts, "; ")}${carriedOn(findings)}`,
		"Add a fallback model or provider with backoff, and check the provider's status page.",
		findings,
	)
}

function refusalCheck(findings: readonly SessionFinding[]): SessionCheck {
	const identity: CheckIdentity = { id: "refusals", name: "Refusals", fixArea: "prompt" }
	const found = findings[0]
	if (found === undefined) return check(identity, "passed", "No reply was refused or filtered")
	const n = total(findings)
	return check(
		identity,
		foundStatus(findings),
		`${plural(n, "reply", "replies")} ${n === 1 ? "was" : "were"} refused or filtered on ${where(found)}${carriedOn(findings)}`,
		"Review what the model declined; adjust the prompt, or handle refusals in the agent.",
		findings,
	)
}

function replyLengthCheck(
	findings: readonly SessionFinding[],
	llmCalls: readonly AiSessionSpan[],
): SessionCheck {
	const identity: CheckIdentity = { id: "reply-length", name: "Reply length", fixArea: "model" }
	const found = findings[0]
	if (found !== undefined) {
		const n = total(findings)
		const limit = Arr.findFirst(llmCalls, (span) => span.spanId === found.spanId).pipe(
			Option.map((span) => span.genAi.requestMaxTokens),
			Option.getOrUndefined,
		)
		return check(
			identity,
			foundStatus(findings),
			`${plural(n, "reply", "replies")} hit the output token limit${
				limit === undefined ? "" : ` (max_tokens ${formatNumber(limit)})`
			} on ${where(found)}`,
			"Raise max_tokens, or ask for shorter replies.",
			findings,
		)
	}
	if (!Arr.some(llmCalls, (span) => span.genAi.responseFinishReasons !== undefined)) {
		return check(
			identity,
			"skipped",
			"No model call recorded a finish reason, so cut-off replies could not be checked.",
		)
	}
	return check(identity, "passed", "No reply hit its output limit")
}

function structuredOutputCheck(findings: readonly SessionFinding[]): SessionCheck {
	const identity: CheckIdentity = { id: "structured-output", name: "Structured output", fixArea: "prompt" }
	const found = findings[0]
	if (found === undefined) return check(identity, "passed", "No reply was rejected by a schema")
	const n = total(findings)
	return check(
		identity,
		foundStatus(findings),
		`${plural(n, "reply", "replies")} did not match the schema the agent demanded on ${where(found)}${detailText(found)}${carriedOn(findings)}`,
		"Add an example of the field to the prompt, or relax the schema.",
		findings,
	)
}

function toolAvailabilityCheck(findings: readonly SessionFinding[], summary: SessionSummary): SessionCheck {
	const identity: CheckIdentity = {
		id: "tool-availability",
		name: "Tool availability",
		fixArea: "integration",
	}
	if (findings.length === 0) {
		return check(
			identity,
			"passed",
			summary.tools.length === 0 ? "No tool was called" : "Every tool the agent called could run",
		)
	}
	return check(
		identity,
		foundStatus(findings),
		`${clauses(
			findings,
			(finding) => `${toolName(finding)} could not run on ${where(finding)}${detailText(finding)}`,
		)}${carriedOn(findings)}`,
		"Connect the integration or grant the permission the tool needs, then re-run.",
		findings,
	)
}

function toolTimeoutCheck(findings: readonly SessionFinding[], summary: SessionSummary): SessionCheck {
	const identity: CheckIdentity = { id: "tool-timeouts", name: "Tool timeouts", fixArea: "tool" }
	if (findings.length === 0) {
		const slowest = [...summary.tools].sort((a, b) => Num.subtract(b.slowestMs, a.slowestMs))[0]
		return check(
			identity,
			"passed",
			slowest === undefined
				? "No tool was called"
				: `No tool call timed out; the slowest was \`${slowest.name}\` at ${formatSessionDuration(slowest.slowestMs)}`,
		)
	}
	return check(
		identity,
		foundStatus(findings),
		`${clauses(
			findings,
			(finding) =>
				`${toolName(finding)} timed out ${times(finding.count)} on ${where(finding)}${detailText(finding)}`,
		)}${carriedOn(findings)}`,
		"Raise the tool's timeout, or make the tool faster.",
		findings,
	)
}

function toolArgumentsCheck(findings: readonly SessionFinding[], summary: SessionSummary): SessionCheck {
	const identity: CheckIdentity = { id: "tool-arguments", name: "Tool arguments", fixArea: "tool" }
	if (findings.length === 0) {
		return check(
			identity,
			"passed",
			summary.tools.length === 0 ? "No tool was called" : "Every tool call was accepted as sent",
		)
	}
	const tools = [...new Set(Arr.map(findings, toolName))]
	return check(
		identity,
		foundStatus(findings),
		`${clauses(
			findings,
			(finding) =>
				`${toolName(finding)} rejected ${plural(finding.count, "call")} on ${where(finding)}${detailText(finding)}`,
		)}${carriedOn(findings)}`,
		`Tighten ${Arr.join(tools, ", ")}'s description or schema so the model sends what it needs.`,
		findings,
	)
}

function toolErrorCheck(findings: readonly SessionFinding[], summary: SessionSummary): SessionCheck {
	const identity: CheckIdentity = { id: "tool-errors", name: "Tool errors", fixArea: "tool" }
	if (findings.length === 0) {
		const calls = summary.work.toolCalls
		// Failures the other tool checks classified — unavailable, timed out,
		// rejected arguments — are not this row's to deny.
		const failed = Arr.reduce(summary.tools, 0, (sum, tool) => Num.sum(sum, tool.failed))
		return check(
			identity,
			"passed",
			calls === 0
				? "No tool was called"
				: failed === 0
					? `${plural(calls, "tool call")}, none failed`
					: `${plural(calls, "tool call")}; the ${failed === 1 ? "one that failed is" : `${failed} that failed are`} named by the checks above`,
		)
	}
	// The count only: the evidence rows under it name each call, its turn and
	// its line, and the Overview's tool ledger has the rest.
	const headline = `${plural(total(findings), "tool call")} failed`
	return check(
		identity,
		foundStatus(findings),
		`${headline}${carriedOn(findings)}`,
		"Fix the tool, or make its error text say what to do next.",
		findings,
	)
}

/** Errored spans nothing classified and no tool owns: the catch-all row,
 *  present only when there is something in it. */
function otherErrorsCheck(findings: readonly SessionFinding[]): SessionCheck[] {
	if (findings.length === 0) return []
	const identity: CheckIdentity = { id: "other-errors", name: "Other errors", fixArea: undefined }
	return [
		check(
			identity,
			foundStatus(findings),
			`${clauses(
				findings,
				(finding) =>
					`\`${finding.label}\` ${times(finding.count)} on ${where(finding)}${detailText(finding)}`,
			)}${carriedOn(findings)}`,
			"Open the span for the framework's own message.",
			findings,
		),
	]
}

function stallCheck(findings: readonly SessionFinding[]): SessionCheck {
	const identity: CheckIdentity = { id: "stalls", name: "Stalls", fixArea: "instrumentation" }
	if (findings.length === 0) return check(identity, "passed", "No gap over 30s inside a turn")
	return check(
		identity,
		foundStatus(findings),
		clauses(
			findings,
			(finding) =>
				`Nothing ran for ${Str.replace(/^idle /, "")(finding.label)} inside ${where(finding)}`,
		),
		"Check what ran before the gap; untraced time inside a turn is usually a queue, a sleep or a wait for approval.",
		findings,
	)
}

/** Claude, by provider or through any gateway by model. */
const isClaude = (span: AiSessionSpan): boolean =>
	span.genAi.providerName === "anthropic" || /claude/i.test(spanModel(span) ?? "")

/** The emitter's own cache keys, or the gateway's buckets, which it stamps
 *  from dialect spellings the detail decode may not alias. */
const reportsCache = (span: AiSessionSpan): boolean =>
	span.genAi.usageCacheReadInputTokens !== undefined ||
	span.genAi.usageCacheCreationInputTokens !== undefined ||
	span.genAi.mapleCacheReadTokens !== undefined ||
	span.genAi.mapleCacheWriteTokens !== undefined

/**
 * One span per model call, so a call observed at several levels (OpenRouter's
 * `LLM Generation` over its `generation`) is judged once — and, when the span
 * counted for it reported no cache usage, another observation of the same
 * response that did (an app span beside its gateway's mirror).
 */
function cacheObservations(spans: readonly AiSessionSpan[]): readonly AiSessionSpan[] {
	const byResponse = new Map<string, AiSessionSpan>()
	for (const span of spans) {
		const responseId = span.genAi.responseId
		if (responseId !== undefined && responseId !== "" && reportsCache(span))
			byResponse.set(responseId, span)
	}
	return Arr.map(sessionLlmCalls(spans), (call) =>
		reportsCache(call) ? call : (byResponse.get(call.genAi.responseId ?? "") ?? call),
	)
}

function promptCacheCheck(llmCalls: readonly AiSessionSpan[]): SessionCheck {
	const identity: CheckIdentity = { id: "prompt-cache", name: "Prompt cache", fixArea: "prompt" }
	const reporting = Arr.filter(llmCalls, reportsCache)
	if (reporting.length === 0) {
		return check(
			identity,
			"skipped",
			"No model call reported cache usage, so the prompt cache could not be checked.",
		)
	}
	// The first cacheable call cannot hit a cache nothing has written yet.
	const cacheable = Arr.flatMap(reporting, (span) => {
		const buckets = spanTokenBuckets(span)
		if (buckets === undefined) return []
		const prompt = Num.sum(Num.sum(buckets.input, buckets.cacheRead), buckets.cacheWrite)
		const uncachedClaude = isClaude(span) && Num.sum(buckets.cacheRead, buckets.cacheWrite) === 0
		const minimum = uncachedClaude ? CLAUDE_CACHE_MIN_PROMPT_TOKENS : CACHE_MIN_PROMPT_TOKENS
		return prompt >= minimum ? [{ read: buckets.cacheRead, prompt }] : []
	})
	const calls = cacheable.slice(1)
	if (calls.length < CACHE_MIN_CALLS) {
		return check(
			identity,
			"skipped",
			`Only ${plural(cacheable.length, "model call")} had a prompt long enough to cache; at least ${Num.increment(CACHE_MIN_CALLS)} are needed to judge the prompt cache.`,
		)
	}
	const rate = Num.divideUnsafe(
		Arr.reduce(calls, 0, (sum, call) => Num.sum(sum, call.read)),
		Arr.reduce(calls, 0, (sum, call) => Num.sum(sum, call.prompt)),
	)
	const misses = Arr.filter(
		calls,
		(call) => Num.divideUnsafe(call.read, call.prompt) < CACHE_HIT_MIN_RATE,
	).length
	const rateText = `${Num.round(Num.multiply(rate, 100), 0)}%`
	if (rate < CACHE_HIT_MIN_RATE) {
		return check(
			identity,
			"warning",
			`Cache hit rate ${rateText} over ${plural(calls.length, "call")}; ${misses} missed the cache`,
			"Keep the prompt prefix stable: system prompt and tool list first, nothing that changes every call at the top.",
		)
	}
	return check(identity, "passed", `Cache hit rate ${rateText} over ${plural(calls.length, "call")}`)
}

function plural(n: number, noun: string, nouns = `${noun}s`): string {
	return `${formatNumber(n)} ${n === 1 ? noun : nouns}`
}

function times(n: number): string {
	return n === 1 ? "once" : n === 2 ? "twice" : `${n}×`
}

function total(findings: readonly SessionFinding[]): number {
	return Arr.reduce(findings, 0, (sum, finding) => Num.sum(sum, finding.count))
}

/** The first few findings phrased and joined, the rest counted: a session
 *  with two hundred repeated tools gets a sentence, not a page. */
function clauses(
	findings: readonly SessionFinding[],
	phrase: (finding: SessionFinding) => string,
	separator = "; ",
): string {
	const shown = Arr.join(Arr.map(findings.slice(0, HEADLINE_MAX_CLAUSES), phrase), separator)
	const rest = Num.subtract(findings.length, HEADLINE_MAX_CLAUSES)
	return rest > 0 ? `${shown}${separator}and ${rest} more` : shown
}

/** `turn 14 (final)`, `turns 9, 11` — the finding's own attribution, read in a sentence. */
function where(finding: SessionFinding): string {
	return replaceWith(finding.turnText, /^(Turn|Segment)/, (word) => Str.toLowerCase(word))
}

function toolName(finding: SessionFinding): string {
	return `\`${finding.tool ?? finding.label}\``
}

function detailText(finding: SessionFinding): string {
	return finding.detail === undefined ? "" : `: ${finding.detail}`
}

/** A failure the session survived says so: it is what separates a row worth
 *  a look from the thing that ended the run. */
function carriedOn(findings: readonly SessionFinding[]): string {
	return endedTheRun(findings) ? "" : "; the session carried on"
}
