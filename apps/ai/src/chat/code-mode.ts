/**
 * `run_code`: one tool whose input is a JavaScript program that calls the turn's read-only Maple
 * tools as `maple.<tool>(input)`. A model batches reads and keeps only what it needs, instead of
 * paying a full model round trip, and a re-sent prompt, per call.
 *
 * The program runs in the `CodeExecutor` the caller provides: a Dynamic Worker with no network in
 * production, the in-process substitute in tests. Its only authority is calling these tools back
 * through the engine, so tenancy, rulesets, spans and review coverage are the tools' own.
 */
import { CodeExecutionLimits, type CodeExecutor } from "@yielded/agent/code-executor"
import * as CodeMode from "@yielded/agent/code-mode"
import { Duration, Layer, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { type Tool, Toolkit } from "effect/ai"
import { type GenAiContent, toolLayerWithContent } from "../platform/genai-spans"
import { TOOL_CONCURRENCY } from "./budgets"
import { PR_REVIEW_TOOLS } from "./permissions"

export const RUN_CODE = "run_code"

/**
 * The reads a program may make: every read tool an investigation or a review called in the week to
 * 2026-10-22, plus the review's own. Curated rather than "every allowed tool" because the executor
 * takes at most 64 methods per namespace, and the read-only catalogue is larger.
 */
export const CODE_MODE_TOOLS: ReadonlySet<string> = new Set([
	...PR_REVIEW_TOOLS,
	"ci_runs",
	"compare_commits",
	"compare_log_patterns",
	"compare_operations",
	"compare_periods",
	"describe_warehouse_tables",
	"diagnose_service",
	"find_slow_traces",
	"get_agent_session_transcript",
	"get_alert_rule",
	"get_incident_timeline",
	"get_session_transcript",
	"ingest_freshness",
	"inspect_infra",
	"inspect_security_audit_run",
	"inspect_security_finding",
	"inspect_span",
	"inspect_trace",
	"list_agent_sessions",
	"list_alert_checks",
	"list_alert_incidents",
	"list_alert_rules",
	"list_error_issue_events",
	"list_error_issues",
	"list_infra",
	"list_integrations",
	"list_security_audit_runs",
	"list_security_findings",
	"list_source_repositories",
	"mine_log_patterns",
	"query_data",
	"run_sql",
	"search_logs",
	"search_sessions",
])

/** Appended to the system prompt of a run that offers `run_code`, and to its child reviewers'. */
export const CODE_MODE_GUIDANCE = `## Reading with run_code

\`run_code\` is your default way to read. Every tool call re-sends this whole conversation, so one program that makes ten reads and returns what matters costs a tenth of ten calls. Use it whenever you need more than one read, or a large read of which you keep a part: the diffs of several files, a grep then the files it hits, a query per service. Return the lines, rows or counts you will use, not whole results. Call a tool directly when you need exactly one result in full.`

/** What a program may hand back to the conversation; a tool's own answer is capped at 50 KiB. */
const MAX_EGRESS_BYTES = 128 * 1024

const LIMITS = CodeExecutionLimits.make({
	maxSourceBytes: 64 * 1024,
	// 32 calls, 4 at a time (a direct batch's fan-out), finish inside this even at the 5-10 s a
	// warehouse query can take.
	maxWallTime: Duration.seconds(120),
	maxHostCalls: 32,
	maxHostCallConcurrency: TOOL_CONCURRENCY,
	// No `cpuMillis`: the Dynamic Worker's platform CPU limit stops a runaway loop, and the test
	// executor refuses a limit it cannot enforce.
	maxLogBytes: 64 * 1024,
	maxResultBytes: MAX_EGRESS_BYTES,
	maxHostCallArgumentBytes: 64 * 1024,
	maxHostCallResultBytes: 1024 * 1024,
})

const description = (methods: ReadonlyArray<string>) =>
	Arr.join(
		[
			"Run a JavaScript program that calls Maple tools, for several independent reads at once or for reading a lot and keeping a little.",
			"`code` is one async arrow function, `async () => { ... }`, never a bare function body.",
			"`maple.<tool>(input)` takes the same input as the tool of that name and resolves to its text result; a failed call rejects. When a call may fail, use `Promise.allSettled` so one failure does not discard the other results.",
			"Return only what you need (matching lines, a summary, counts): the whole result is added to the conversation.",
			'Example: async () => { const [diff, uses] = await Promise.allSettled([maple.pr_file_diff({ repository: "owner/name", number: 1, paths: ["src/a.ts", "src/b.ts"] }), maple.sandbox_grep({ repository: "owner/name", pattern: "retryBudget" })]); return { catches: diff.status === "fulfilled" ? diff.value.split("\\n").filter((line) => line.includes("catch")) : String(diff.reason), uses: uses.status === "fulfilled" ? uses.value.split("\\n").slice(0, 20) : String(uses.reason) } }',
			`Up to ${LIMITS.maxHostCalls} calls, ${Duration.toSeconds(LIMITS.maxWallTime)} s and ${MAX_EGRESS_BYTES / 1024} KiB of result per program; past that the program fails and returns nothing.`,
			`Methods: ${Arr.join(
				Arr.map(methods, (method) => `maple.${method}`),
				", ",
			)}.`,
		],
		"\n",
	)

/**
 * A failed program as its span reads it: the failure's kind and message, then each read that did
 * not succeed. A read's rejection the program let escape is the message, which names no tool.
 */
const programFailureText = (error: CodeMode.CodeModeFailure): string => {
	const calls = error.calls ?? []
	const omitted = error.omittedCalls ?? 0
	return Arr.join(
		[
			`${error.errorTag}: ${error.message}`,
			...Arr.flatMap(calls, (call) =>
				call.status === "succeeded"
					? []
					: [
							`maple.${call.toolName} (call ${call.sequenceIndex + 1} of ${calls.length + omitted}) ${call.status}${call.errorTag === undefined ? "" : `: ${call.errorTag}`}`,
						],
			),
			...(omitted === 0 ? [] : [`${omitted} more calls not listed`]),
		],
		"\n",
	)
}

// Opens a program the executor parses as it is, once leading comments are gone: an async arrow
// function or a function, inside any grouping parentheses. Linear: no part can match another's text.
const RUNNABLE_OPENING = /^[(\s]*(?:async\b|function\b|\)\s*=>)/
const STATEMENT_OPENING = /^(?:const|let|var|return|if|for|while|throw|try|class|function)\b/
// A closing fence may be longer than the opening one.
const CODE_FENCE = /^```[a-z]*\n([\s\S]*?)\n?`{3,}$/

/** `code` without its leading `//` and `/* *\/` comments, by a scan rather than a pattern. */
const withoutLeadingComments = (code: string): string => {
	let rest = Str.trimStart(code)
	for (;;) {
		const current = rest
		if (Str.startsWith("//")(current)) {
			rest = Option.match(Str.indexOf("\n")(current), {
				onNone: () => "",
				onSome: (end) => Str.trimStart(Str.slice(end + 1)(current)),
			})
		} else if (Str.startsWith("/*")(current)) {
			const inner = Str.slice(2)(current)
			const end = Str.indexOf("*/")(inner)
			if (Option.isNone(end)) return current
			rest = Str.trimStart(Str.slice(end.value + 2)(inner))
		} else return current
	}
}

/**
 * The `code` a model sent, as one async arrow function. Models often send a bare body
 * (`const a = await maple.x(...); return a`) or a fenced block despite the description, and the
 * executor refuses both as a syntax error, which costs a model round trip to fix.
 */
export const asProgram = (code: string): string => {
	const trimmed = Str.trim(code)
	const unfenced = Str.trim(CODE_FENCE.exec(trimmed)?.[1] ?? trimmed)
	const body = withoutLeadingComments(unfenced)
	if (RUNNABLE_OPENING.test(body)) return unfenced
	// One expression keeps its value; a body of statements gets a block. The closing parenthesis
	// goes on its own line, so a trailing `//` comment cannot swallow it.
	// No `;` and no line that opens a statement: one expression, even over several lines.
	const oneExpression =
		!Str.includes(";")(body) &&
		!Arr.some(Str.split("\n")(body), (line) => STATEMENT_OPENING.test(Str.trim(line)))
	return oneExpression ? `async () => (\n${unfenced}\n)` : `async () => {\n${unfenced}\n}`
}

/**
 * `run_code` over `tools`, or undefined when there is nothing to call. `handlers` provides those
 * tools' handlers; the program's calls run through them.
 */
export const buildCodeMode = <T extends Tool.Any, H, E, R>(
	tools: Readonly<Record<string, T>>,
	handlers: Layer.Layer<H, E, R>,
	executor: Layer.Layer<CodeExecutor>,
	content: GenAiContent,
	/** The direct tools are withheld, so the description carries their schemas instead. */
	only = false,
) => {
	const methods = Rec.keys(tools).sort()
	if (methods.length === 0) return undefined
	const definition = CodeMode.make(RUN_CODE, {
		description: description(methods),
		// Offered alongside the direct tools, the model has every schema already.
		includeDeclarations: only,
		tools: { maple: tools },
		limits: LIMITS,
		maxEgressBytes: MAX_EGRESS_BYTES,
	})
	return {
		tool: RUN_CODE,
		toolkit: Toolkit.make(definition.tool),
		// The engine registers this handler itself, so its span content is recorded here.
		layer: toolLayerWithContent(definition.tool, definition.handlers, programFailureText, content, {
			argument: "code",
			rewrite: asProgram,
		}).pipe(Layer.provide(handlers), Layer.provide(executor)),
	}
}
