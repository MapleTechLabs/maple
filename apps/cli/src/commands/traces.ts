import * as Command from "effect/cli/Command"
import * as Argument from "effect/cli/Argument"
import * as Flag from "effect/cli/Flag"
import { Number as Num, Effect, Option, String as Str } from "effect"
import * as f from "../lib/flags"
import { CliNotFoundError, CliUsageError } from "../lib/errors"
import { traceLink, withTraceLinks } from "../lib/local-links"
import { printResult } from "../lib/output"
import { slowTracesView, spanView, traceView, tracesView } from "../lib/views"
import { describeWindow, normalizeTimestamp, resolveRangeChecked } from "../core/time"
import * as Ops from "../core/operations"
import { assertKnownService } from "./services"

const spanName = f.optionalText(
	Flag.String("span-name").pipe(Flag.withDescription("Filter by span name (substring, case-insensitive)")),
)
const minDuration = Flag.optional(
	Flag.Int("min-duration-ms").pipe(Flag.withDescription("Minimum duration in milliseconds")),
)
const maxDuration = Flag.optional(
	Flag.Int("max-duration-ms").pipe(Flag.withDescription("Maximum duration in milliseconds")),
)
const httpMethod = f.optionalText(
	Flag.String("http-method").pipe(Flag.withDescription("Filter by HTTP method (GET, POST, ...)")),
)
const attr = Flag.String("attr").pipe(
	Flag.withDescription(
		"Filter by span attribute: key=value for exact match, or bare key for existence (repeatable in local mode with --span-name)",
	),
	Flag.atLeast(0),
)

export type ParsedAttrFilter = Readonly<{
	key: string
	value: string
	mode: "equals" | "exists"
}>

export const parseAttrFilter = (raw: string): Effect.Effect<ParsedAttrFilter, CliUsageError> => {
	const parsed = Option.match(Str.indexOf("=")(raw), {
		onNone: (): ParsedAttrFilter => ({ key: Str.trim(raw), value: "", mode: "exists" }),
		onSome: (at): ParsedAttrFilter => {
			const key = Str.trim(Str.slice(0, at)(raw))
			const value = Str.trim(Str.slice(Num.increment(at))(raw))
			return value === "" ? { key, value: "", mode: "exists" } : { key, value, mode: "equals" }
		},
	})
	if (parsed.key === "") {
		return Effect.fail(
			new CliUsageError({
				message: `invalid --attr filter ${JSON.stringify(raw)}: attribute key cannot be empty`,
				hint: "use --attr key=value for an exact match, or --attr key to require the attribute to exist",
			}),
		)
	}
	return Effect.succeed(parsed)
}

export const traces = Command.make("traces", {
	since: f.since,
	start: f.start,
	end: f.end,
	service: f.service,
	environment: f.environment,
	spanName,
	hasError: f.hasError,
	minDuration,
	maxDuration,
	httpMethod,
	attr,
	limit: f.limit,
	offset: f.offset,
}).pipe(
	Command.withDescription("Search traces (root spans), or individual spans with --span-name"),
	Command.withExamples([
		{
			command: "maple traces -s checkout-service --errors",
			description: "Failed traces for one service",
		},
		{
			command:
				"maple traces -s maple-ai --span-name tools/call --attr error.type=rate_limited --since 1h",
			description: "Failed MCP tool call spans with a specific error.type",
		},
		{
			command: "maple traces --min-duration-ms 1000 --since 1h",
			description: "Traces slower than a second",
		},
	]),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const range = yield* resolveRangeChecked(a)
			const window = describeWindow(a, range)
			const attributeFilters = yield* Effect.forEach(a.attr, parseAttrFilter)
			const result = yield* Ops.searchTraces({
				range,
				service: a.service,
				environment: a.environment,
				spanName: a.spanName,
				hasError: a.hasError,
				minDurationMs: a.minDuration,
				maxDurationMs: a.maxDuration,
				httpMethod: a.httpMethod,
				attributeFilters,
				limit: a.limit,
				offset: a.offset,
			})
			if (result.spans.length === 0 && Option.isSome(a.service) && a.offset === 0) {
				yield* assertKnownService(a.service.value, range, window)
			}
			const localUiBase = yield* Ops.localUiBase
			const output = Option.match(localUiBase, {
				onNone: () => result,
				onSome: (base) => ({ ...result, spans: withTraceLinks(base, result.spans) }),
			})
			yield* printResult(output, tracesView(`No traces matched in ${window}`))
		}),
	),
)

const TRACE_ID_RE = /^[0-9a-f]{32}$/
const SPAN_ID_RE = /^[0-9a-f]{16}$/

/** A trace id as stored: lower case, 32 hex characters. */
export const checkedTraceId = (raw: string): Effect.Effect<string, CliUsageError> => {
	const traceId = Str.toLowerCase(Str.trim(raw))
	return TRACE_ID_RE.test(traceId)
		? Effect.succeed(traceId)
		: Effect.fail(
				new CliUsageError({
					message: `"${raw}" is not a trace id`,
					hint: "trace ids are 32 hex characters, e.g. 4bf92f3577b34da6a3ce929d0e0e4736",
				}),
			)
}

/** A span id as stored: lower case, 16 hex characters. */
export const checkedSpanId = (raw: string): Effect.Effect<string, CliUsageError> => {
	const spanId = Str.toLowerCase(Str.trim(raw))
	return SPAN_ID_RE.test(spanId)
		? Effect.succeed(spanId)
		: Effect.fail(
				new CliUsageError({
					message: `"${raw}" is not a span id`,
					hint: TRACE_ID_RE.test(spanId)
						? "that is a trace id: pass it first, then the 16 hex character span id"
						: "span ids are 16 hex characters, e.g. 00f067aa0ba902b7; `maple trace <trace-id>` lists them",
				}),
			)
}

export const trace = Command.make("trace", {
	traceId: Argument.String("trace-id").pipe(Argument.withDescription("Trace ID: 32 hex characters")),
	since: Flag.optional(
		Flag.String("since").pipe(
			Flag.withDescription(
				`Look back this far (e.g. 6h, 7d). Default: the last 24h, then up to ${Ops.TRACE_LOOKBACK_DAYS}d`,
			),
		),
	),
	start: f.start,
	end: f.end,
}).pipe(
	Command.withDescription("Inspect a trace: full span tree + correlated logs"),
	Command.withExamples([
		{
			command: "maple trace 4bf92f3577b34da6a3ce929d0e0e4736",
			description: "Span tree and logs for one trace",
		},
		{
			command: "maple trace 4bf92f3577b34da6a3ce929d0e0e4736 --since 7d --format table",
			description: "Search a wider window and print a tree",
		},
	]),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const traceId = yield* checkedTraceId(a.traceId)
			const explicit = Option.isSome(a.since) || Option.isSome(a.start) || Option.isSome(a.end)
			const windowFlags = { since: Option.getOrElse(a.since, () => "24h"), start: a.start, end: a.end }
			const range = explicit ? yield* Effect.asSome(resolveRangeChecked(windowFlags)) : Option.none()
			const result = yield* Ops.inspectTrace({ traceId, range })
			if (result.spans.length === 0) {
				const window = Option.match(range, {
					onNone: () => `the last ${Ops.TRACE_LOOKBACK_DAYS}d`,
					onSome: (range) => describeWindow(windowFlags, range),
				})
				return yield* new CliNotFoundError({
					message: `trace ${traceId} not found in ${window}`,
					hint: Option.isNone(range)
						? "pass --start/--end to search an older window"
						: "try a wider window, e.g. --since 7d",
				})
			}
			const localUiBase = yield* Ops.localUiBase
			const output = Option.match(localUiBase, {
				onNone: () => result,
				onSome: (base) => ({ url: traceLink(base, traceId), ...result }),
			})
			yield* printResult(output, traceView)
		}),
	),
)

export const span = Command.make("span", {
	traceId: Argument.String("trace-id").pipe(Argument.withDescription("Trace ID: 32 hex characters")),
	spanId: Argument.String("span-id").pipe(
		Argument.withDescription("Span ID: 16 hex characters (the `spanId` of a `maple trace` span)"),
	),
	timestamp: Flag.optional(
		Flag.String("timestamp").pipe(
			Flag.withDescription(
				"A time near the span, e.g. its trace's start: reads the hour around it instead of locating the trace first",
			),
		),
	),
}).pipe(
	Command.withDescription(
		"Inspect one span of a trace: name, status, duration and its complete span and resource attributes",
	),
	Command.withExamples([
		{
			command: "maple span 4bf92f3577b34da6a3ce929d0e0e4736 00f067aa0ba902b7",
			description: "Every attribute of one span",
		},
		{
			command:
				"maple span 4bf92f3577b34da6a3ce929d0e0e4736 00f067aa0ba902b7 --timestamp 2026-09-25T22:00:00Z --format table",
			description: "Skip the trace lookup with a time near the span",
		},
	]),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const traceId = yield* checkedTraceId(a.traceId)
			const spanId = yield* checkedSpanId(a.spanId)
			const at = yield* Option.match(a.timestamp, {
				onNone: () => Effect.succeed(Option.none<string>()),
				onSome: (raw) => Effect.asSome(Effect.fromResult(normalizeTimestamp(raw, "--timestamp"))),
			})
			const result = yield* Ops.inspectSpan({ traceId, spanId, at })
			if (!result.found) {
				return yield* new CliNotFoundError({
					message: `span ${spanId} not found in trace ${traceId}`,
					hint: "list the trace's span ids with `maple trace <trace-id>`",
				})
			}
			const localUiBase = yield* Ops.localUiBase
			const output = Option.match(localUiBase, {
				onNone: () => result,
				onSome: (base) => ({ url: traceLink(base, traceId), ...result }),
			})
			yield* printResult(output, spanView)
		}),
	),
)

export const slowTraces = Command.make("slow-traces", {
	since: f.since,
	start: f.start,
	end: f.end,
	service: f.service,
	environment: f.environment,
	limit: f.limit,
}).pipe(
	Command.withDescription("Find the slowest traces with duration stats"),
	Command.withExamples([
		{ command: "maple slow-traces --since 1h", description: "Slowest traces in the last hour" },
		{ command: "maple slow-traces -s api -n 5 --format table", description: "Top five for one service" },
	]),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const range = yield* resolveRangeChecked(a)
			const result = yield* Ops.findSlowTraces({
				range,
				service: a.service,
				environment: a.environment,
				limit: a.limit,
			})
			const localUiBase = yield* Ops.localUiBase
			const output = Option.match(localUiBase, {
				onNone: () => result,
				onSome: (base) => ({ ...result, traces: withTraceLinks(base, result.traces) }),
			})
			yield* printResult(output, slowTracesView(`No traces in ${describeWindow(a, range)}`))
		}),
	),
)
