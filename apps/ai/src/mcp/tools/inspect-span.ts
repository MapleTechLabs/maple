import { dashboardPage } from "../lib/dashboard-page"
import type { McpToolRegistrar } from "./types"
import { warehouseReadHandlers, warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { formatDurationFromMs, toSecondTimestamp, untrustedText } from "../lib/format"
import * as P from "../lib/params"
import { logWindowAround } from "../lib/time"
import { readHorizonDays } from "../lib/read-horizon"
import { doc, type DocBlock } from "../lib/tool-doc"
import {
	Number as Num,
	DateTime,
	Effect,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { hasAiSignal, renderAiSpan } from "../lib/render-ai-span"
import {
	MAX_LINKED_FROM,
	MAX_NAME_CHARS,
	boundLinkedFrom,
	boundSpanEvents,
	boundSpanLinks,
	clipText,
	droppedText,
	eventBlocks,
	flagsText,
	infraNextCalls,
	linkBlocks,
	linkedFromBlocks,
	oneIn,
	spanInfraTargets,
} from "../lib/span-detail-fields"
import { InspectSpanOutput } from "@maple/mcp-outputs"
import { detectPlatform, type PlatformSummary } from "@maple/domain/cloud-platform"
import { parseWarehouseDateTime } from "@maple/query-engine"
import {
	linkedFrom,
	MIN_SAMPLED_RATE,
	spanDetail,
	spanFidelity,
	type SpanDetailResult,
} from "@maple/query-engine/observability"
import { AI_SESSION_SPANS_MAX_SPANS, GetAiSessionSpansRequest, TraceIdHex } from "@maple/domain/http"
import { AiSessionReadService } from "@maple/backend-observability/ai-sessions/AiSessionReadService"
import { padSessionWindow } from "@maple/agent-sessions"

/** What to do about a trace whose spans no read can carry. */
const TRACE_TOO_LARGE =
	"The decode needs the whole trace in one read — use `inspect_trace` for its span tree instead."

/** The same, as the note under a skipped decode. */
const TRACE_TOO_LARGE_NOTE =
	"the trace is too large to read in one call; `inspect_trace` shows it a page at a time."

/**
 * The AI read pins the trace id into a warehouse param, so it must be the
 * 32-hex shape the domain requires; a span in a trace stored under any other
 * id shape still gets its raw attributes, just not the decoded view.
 */
const isTraceIdHex = Schema.is(TraceIdHex)

type Output = typeof InspectSpanOutput.Type

/** The span row and the platform it ran on, beside the raw attribute maps. */
export const spanDetailOutput = (result: SpanDetailResult) => {
	const platform = result.found
		? detectPlatform(result.spanAttributes, result.resourceAttributes)
		: undefined
	const scope = Option.filter(
		Option.fromNullishOr(result.scope),
		(value) => value.name !== "" || value.version !== "",
	)
	const sampleRate = Option.filter(
		Option.fromNullishOr(result.sampleRate),
		(rate) => rate > MIN_SAMPLED_RATE,
	)
	const infra = result.found ? spanInfraTargets(result.resourceAttributes) : []
	return {
		traceId: result.traceId,
		spanId: result.spanId,
		found: result.found,
		...result.span,
		...Option.match(Option.fromUndefinedOr(platform), {
			onNone: () => undefined,
			onSome: (platform) => ({ platform }),
		}),
		attributes: result.spanAttributes,
		resourceAttributes: result.resourceAttributes,
		...Option.match(Option.fromUndefinedOr(result.events), {
			onNone: () => undefined,
			onSome: boundSpanEvents,
		}),
		...Option.match(Option.fromUndefinedOr(result.links), {
			onNone: () => undefined,
			onSome: boundSpanLinks,
		}),
		...Option.match(scope, {
			onNone: () => undefined,
			onSome: ({ name, version }) => ({
				scope: { name: clipText(name, MAX_NAME_CHARS), version: clipText(version, MAX_NAME_CHARS) },
			}),
		}),
		...(Option.isSome(sampleRate) ? { sampleRate: sampleRate.value } : undefined),
		...(result.found ? spanFidelity(result) : undefined),
		...(infra.length === 0 ? undefined : { infra }),
	}
}

const spanBlocks = (output: Output): Array<DocBlock> => {
	if (output.spanName === undefined) return []
	const status =
		output.statusCode === "Error" && output.statusMessage
			? `Error: ${untrustedText(output.statusMessage, 500)}`
			: output.statusCode
	return [
		doc.fields([
			["Name", output.spanName],
			["Stored name", output.rawSpanName],
			["Service", output.serviceName],
			["Kind", output.spanKind],
			[
				"Duration",
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(output.durationMs), formatDurationFromMs),
				),
			],
			["Started", output.startTime],
			["Status", status],
			[
				"Scope",
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(output.scope), (scope) =>
						untrustedText(Str.trim(`${scope.name} ${scope.version}`), 200),
					),
				),
			],
			[
				"Sampled",
				Option.getOrUndefined(
					Option.map(
						Option.fromUndefinedOr(output.sampleRate),
						(sampleRate) =>
							`${oneIn(sampleRate)}: this stored span stands for about ${Number(sampleRate.toFixed(2))} spans`,
					),
				),
			],
			["Flags", flagsText(output)],
			["Dropped by SDK", droppedText(output)],
		]),
	]
}

const millis = (ms: number | undefined) =>
	Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ms), (ms) => `${ms}ms`))

const platformBlocks = (platform: PlatformSummary | undefined): Array<DocBlock> => {
	if (platform === undefined) return []
	switch (platform._tag) {
		case "cloudflare":
			return [
				doc.heading("Cloudflare Worker"),
				doc.fields([
					["Script", platform.scriptName],
					["Version", platform.scriptVersion],
					["Handler", platform.handler],
					["Execution model", platform.executionModel],
					["Colo", platform.colo],
					["Region", platform.region],
					[
						"Location",
						Arr.join(
							Arr.filter([platform.city, platform.countryCode], (part) => part !== undefined),
							", ",
						) || undefined,
					],
					["CPU time", millis(platform.cpuTimeMs)],
					["Wall time", millis(platform.wallTimeMs)],
					["TTFB", millis(platform.ttfbMs)],
					["Outcome", platform.outcome],
					["Ray ID", platform.rayId],
				]),
				doc.text(WORKERS_LIMITS),
			]
		case "cloud":
			return [
				doc.heading("Cloud platform"),
				doc.fields([
					["Provider", platform.provider],
					["Platform", platform.platform],
					["Region", platform.region],
					["Availability zone", platform.availabilityZone],
					["Account", platform.accountId],
					["Resource", platform.resourceId],
					["Function", platform.functionName],
					["Function version", platform.functionVersion],
					["Instance", platform.instance],
					["Trigger", platform.trigger],
					[
						"Cold start",
						Option.getOrUndefined(Option.map(Option.fromUndefinedOr(platform.coldStart), String)),
					],
					["Invocation", platform.invocationId],
				]),
			]
	}
}

/** What a Workers span cannot tell on its own; each is a limit, not a diagnosis. */
const WORKERS_LIMITS =
	"Workers limits: the clock only advances on I/O, so a 0ms span may still have done CPU work. " +
	"A trace id in a log or response does not mean its spans were stored (tracing off or not sampled). " +
	"`spanContext().traceFlags` does not reflect head sampling. Automatic propagation has gaps, so a " +
	"missing downstream span does not prove the call did not happen."

const attributeBlocks = (label: string, attrs: Output["attributes"]): Array<DocBlock> => {
	const entries = Rec.toEntries(attrs).sort(([a], [b]) => Str.localeCompare(b)(a))
	if (entries.length === 0) return []
	return [
		doc.heading(`${label} (${entries.length})`),
		doc.list(Arr.map(entries, ([k, v]) => `${untrustedText(k, 200)}: ${untrustedText(v, 500)}`)),
	]
}

/** How many linked spans get their own next step. */
const MAX_LINK_NEXT = 2

const linkNextCalls = (output: Output) =>
	Arr.map(Arr.take(output.links ?? [], MAX_LINK_NEXT), (link) =>
		doc.next(
			"inspect_span",
			{ trace_id: link.traceId, span_id: link.spanId },
			link.traceId === output.traceId
				? "the span this one links to, in the same trace"
				: "the span this one links to, in another trace",
		),
	)

/**
 * The spans that link to this one. An add-on to the span's own row: a store without the span
 * links table, or a role that may not read it, leaves the section out instead of failing the tool.
 */
const spanLinkedFrom = Effect.fn("McpTool.inspectSpan.linkedFrom")(function* (
	traceId: string,
	spanId: string,
	lookbackHours: number,
) {
	return yield* withTenantExecutor(
		linkedFrom({ traceId, spanId, lookbackHours, limit: MAX_LINKED_FROM }),
	).pipe(
		Effect.map((result) => Option.some(boundLinkedFrom(result))),
		Effect.tapError((error) => Effect.annotateCurrentSpan("maple.ai.linked_from_error", error._tag)),
		Effect.orElseSucceed(() => Option.none<ReturnType<typeof boundLinkedFrom>>()),
	)
})

const linkedFromNextCalls = (output: Output) =>
	Arr.map(Arr.take(output.linkedFrom ?? [], MAX_LINK_NEXT), (link) =>
		doc.next(
			"inspect_span",
			{ trace_id: link.traceId, span_id: link.spanId, timestamp: toSecondTimestamp(link.startTime) },
			link.traceId === output.traceId
				? "a span whose producer recorded a link to this one, in the same trace"
				: "a span whose producer recorded a link to this one, in another trace",
		),
	)

const aiBlocks = (output: Output): Array<DocBlock> => {
	const ai = output.ai
	if (ai === undefined) return []
	switch (ai._tag) {
		case "decoded":
			return [doc.text(ai.markdown)]
		case "partial":
			return [
				doc.text(
					ai.hasMore
						? `This is an AI agent span, but only the first ${ai.readSpans} spans of trace ${output.traceId} were read and it is not among them, so its messages and tool calls are not decoded below. ${TRACE_TOO_LARGE}`
						: "This is an AI agent span, but it is not in the AI index yet, so its messages and tool calls are not decoded below; the raw attributes below are complete.",
				),
			]
		case "undecoded":
			return [doc.text(`AI decode skipped: ${ai.reason}`)]
	}
}

export function registerInspectSpanTool(server: McpToolRegistrar) {
	server.define({
		name: "inspect_span",
		title: "Inspect Span",
		description:
			"Full attribute set for one span, with its stored name, status and duration, its span events (name, offset from the span start, attributes; exceptions included), its links to other spans, the spans that link to it (in this trace or another, newest first; a link is a reference the linking span's producer recorded, not verified causation), its instrumentation scope and its sampling rate; `inspect_trace` shows only a trimmed set per span. Events and links are capped and their attribute text clipped, with the count left out stated. It also returns the span's OTLP flags (`sampledFlag`: the W3C sampled bit, which services that follow it use to decide whether to record their part of the trace; `parentIsRemote`: the parent span ran in another process) and `droppedAttributesCount`, `droppedEventsCount` and `droppedLinksCount`: how many of each the SDK dropped at its limits. A count above 0 means the attributes, events or links shown are incomplete at the source; 0 means nothing was dropped. A span stored before these were recorded carries none of them, which means unknown, not zero, and `sampledFlag` is also absent when the SDK reported no flags. When the span's resource names a pod, container, node or host, the next steps include the matching `inspect_infra` call. For a span that ran on a cloud platform (a Cloudflare Worker, a Lambda or other `cloud.*`/`faas.*` producer) it summarizes the platform fields. For an AI agent span (an LLM call, a tool execution, an agent invocation) it also decodes the captured messages and the tool calls it made or executed, with each call's result resolved from the rest of the trace.",
		parameters: Schema.Struct({
			trace_id: P.traceId("The trace ID the span belongs to"),
			span_id: P.spanId("The span ID to inspect (from `inspect_trace` output)"),
			timestamp: P.optionalTimestamp(
				"Timestamp of the span (from search_traces or inspect_trace). Reads the hour around it and skips the lookup of the trace's bounds",
			),
			payload_chars: P.limit({
				default: 2_000,
				max: 20_000,
				description: "Max characters per captured message or payload (AI spans only)",
			}),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Inspecting a span", "Reading span details"],
		handler: Effect.fn("McpTool.inspectSpan")(function* ({
			trace_id,
			span_id,
			timestamp,
			payload_chars,
		}) {
			yield* Effect.annotateCurrentSpan({ "maple.trace.id": trace_id, "maple.span.id": span_id })
			const timestampMs = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(timestamp), parseWarehouseDateTime),
			)
			const timestampHint = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(timestampMs), (timestampMs) =>
					Option.getOrUndefined(Option.map(DateTime.make(timestampMs), DateTime.toDateUtc)),
				),
			)

			// Without a timestamp the trace is located as far back as the org keeps traces.
			const horizonDays = yield* readHorizonDays("traces")
			const lookbackHours = Num.multiply(horizonDays, 24)
			const result = yield* withTenantExecutor(
				spanDetail({
					traceId: trace_id,
					spanId: span_id,
					...Option.match(Option.fromUndefinedOr(timestampHint), {
						onNone: () => undefined,
						onSome: (timestampHint) => ({ timestampHint }),
					}),
					lookbackHours,
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers("span_detail")))

			// The decoded view needs the whole trace, not this span alone: the
			// results of the tool calls a model span requested are captured on the
			// tool spans that ran them.
			const isAiSpan = result.found && hasAiSignal(result.spanAttributes)
			const ai =
				isAiSpan && isTraceIdHex(trace_id)
					? yield* decodeAiSpan({
							traceId: trace_id,
							spanId: span_id,
							timestampMs,
							payloadChars: payload_chars,
						})
					: undefined
			yield* Effect.annotateCurrentSpan({
				"maple.ai.span": isAiSpan,
				"maple.ai.decode": ai?._tag ?? "none",
			})

			const output = spanDetailOutput(result)
			yield* Effect.annotateCurrentSpan("maple.span.platform", output.platform?._tag ?? "none")
			const linked = result.found
				? yield* spanLinkedFrom(trace_id, span_id, lookbackHours)
				: Option.none()
			yield* Effect.annotateCurrentSpan(
				"maple.span.linked_from",
				Option.match(linked, { onNone: () => -1, onSome: (value) => value.linkedFrom.length }),
			)

			return {
				...output,
				...Option.getOrUndefined(linked),
				...Option.match(Option.fromUndefinedOr(ai), {
					onNone: () => undefined,
					onSome: (ai) => ({ ai }),
				}),
				...Option.match(Option.fromUndefinedOr(timestamp), {
					onNone: () => undefined,
					onSome: (timestamp) => ({ timestamp }),
				}),
				...(result.widened === true ? { widened: true } : undefined),
			}
		}),
		render: (output) => {
			const title = `Span ${output.spanId} (trace ${output.traceId})`
			if (!output.found) {
				return {
					title,
					blocks: [],
					empty: {
						message: `Span ${output.spanId} not found in trace ${output.traceId} (searched all retention${output.widened === true ? `, after the hour around ${output.timestamp} missed` : ""}).`,
						hints: [
							"Check that span_id is a 16-hex span id from an `inspect_trace` `span=` suffix, not a trace id, and that it belongs to this trace.",
						],
					},
					next: [
						doc.next(
							"inspect_trace",
							{
								trace_id: output.traceId,
								timestamp: output.widened === true ? undefined : output.timestamp,
							},
							"see the full span tree",
						),
					],
				}
			}
			const noAttributes =
				Rec.keys(output.attributes).length === 0 && Rec.keys(output.resourceAttributes).length === 0
			const ai = output.ai
			return {
				title,
				page: dashboardPage(["traces", output.traceId], {
					t: output.timestamp,
					spanId: output.spanId,
				}),
				scope: [
					["Around", output.timestamp],
					[
						"Note",
						output.widened === true
							? "not within an hour of `timestamp`; found unbounded"
							: undefined,
					],
				],
				blocks: [
					...spanBlocks(output),
					...platformBlocks(output.platform),
					...aiBlocks(output),
					...eventBlocks(output),
					...linkBlocks(output),
					...linkedFromBlocks(output),
					...attributeBlocks("Span attributes", output.attributes),
					...attributeBlocks("Resource attributes", output.resourceAttributes),
					...(noAttributes ? [doc.text("This span has no attributes recorded.")] : []),
				],
				next: [
					doc.next(
						"inspect_trace",
						{
							trace_id: output.traceId,
							// The span's own start is inside its trace, unlike a hint that had to widen.
							timestamp:
								output.startTime !== undefined
									? toSecondTimestamp(output.startTime)
									: output.widened === true
										? undefined
										: output.timestamp,
						},
						"see the full span tree",
					),
					doc.next(
						"search_logs",
						{
							trace_id: output.traceId,
							span_id: output.spanId,
							...(output.startTime === undefined
								? undefined
								: logWindowAround(output.startTime, output.durationMs ?? 0)),
						},
						"logs for this span",
					),
					...infraNextCalls(output),
					...linkNextCalls(output),
					...linkedFromNextCalls(output),
					// A vendor that exposed no session key still has a session: the
					// trace itself, under the id the session model synthesises for it.
					...(ai?._tag === "decoded"
						? [
								doc.next(
									"get_agent_session",
									{ session_id: ai.sessionId ?? `trace:${output.traceId}` },
									"the agent session this span ran in",
								),
							]
						: []),
				],
			}
		},
	})
}

const undecoded = (reason: string) => Effect.succeed({ _tag: "undecoded" as const, reason })

const DECODE_LOOKAHEAD_MS = Num.multiply(Num.multiply(24, 60), 60_000)

/**
 * The span's trace, read as agent spans and decoded. The decode is an add-on:
 * the raw attributes above it already answer the question, so a failure of
 * either read below lands as a note rather than as the tool's answer.
 *
 * The read is keyed on the trace and always bounded: `traces` is partitioned
 * by day, so an unbounded lookup seeks every partition. A caller
 * that passed `timestamp` has already named an instant inside the trace, and
 * the pad around it is the one the page reads a session's row with, wide
 * enough that a tool span at the other end of the trace is still inside the
 * window rather than falling out of it and rendering as "not captured".
 * Without a timestamp the trace's own bounds are resolved first, which is the
 * extra seek over `traces` the parameter exists to skip. The session id only
 * labels the read; it is the `trace:<id>` form the session model uses for a
 * vendor that exposed no session key.
 */
const decodeAiSpan = Effect.fn("McpInspectSpan.decodeAiSpan")(
	function* (opts: {
		readonly traceId: string
		readonly spanId: string
		readonly timestampMs: number | undefined
		readonly payloadChars: number
	}) {
		const tenant = yield* CurrentMcpTenant
		const sessionId = `trace:${opts.traceId}`
		const reads = yield* AiSessionReadService
		// With a timestamp the trace's bounds are not resolved: the read looks back
		// an hour and ahead a day, where a tool's result lands after the call that
		// made it; a trace longer than that pages, and the answer says so.
		const window =
			opts.timestampMs === undefined
				? (yield* reads.resolveWindow(tenant, sessionId)).window
				: padSessionWindow(opts.timestampMs, Num.sum(opts.timestampMs, DECODE_LOOKAHEAD_MS))
		// No bounds at all: the trace carries nothing the AI reads can key on, so
		// the raw attributes below are the whole answer.
		if (window === undefined) return undefined

		const page = yield* reads.spans(
			tenant,
			new GetAiSessionSpansRequest({
				sessionId,
				...window,
				traceIds: [opts.traceId],
				limit: AI_SESSION_SPANS_MAX_SPANS,
			}),
		)

		const span = page.data.find((candidate) => candidate.spanId === opts.spanId)
		if (span === undefined) {
			// A page that ended on a cursor read only the FIRST spans of the trace,
			// so absence from it is not absence from the trace; a page that ended
			// without one read all of it, and the span is simply not in the AI
			// index yet. Either way the raw attributes below still answer.
			return {
				_tag: "partial" as const,
				readSpans: page.data.length,
				hasMore: page.nextCursor !== undefined,
			}
		}
		// A trace read that ended on a cursor decodes this span in full, but the
		// results of the calls it made can be on a span past the page.
		const decoded = renderAiSpan(span, page.data, opts.payloadChars, page.nextCursor !== undefined)
		return {
			_tag: "decoded" as const,
			// The leading blank line kept the section apart in the old line-joined text.
			markdown: Str.trim(Arr.join(decoded.lines, "\n")),
			...Option.match(Option.fromUndefinedOr(decoded.sessionId), {
				onNone: () => undefined,
				onSome: (sessionId) => ({ sessionId }),
			}),
		}
	},
	Effect.catchTags({
		...warehouseReadHandlers((error) => undecoded(`the trace read failed — ${error.message}`)),
		"@maple/http/ai-sessions/AiSessionTooLargeError": () => undecoded(TRACE_TOO_LARGE_NOTE),
	}),
)
