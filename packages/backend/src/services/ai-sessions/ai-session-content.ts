// Prompts and replies captured as events: when a model call's span attributes hold no content,
// its `gen_ai.*` span events are read, then the log records correlated to the spans still without
// any. Both reads are bounded by the page's own spans (trace ids, span ids and their time window).

import { MAX_AI_SESSION_SPANS_RESPONSE_BYTES, type TenantContext } from "@maple/domain/http"
import type { AiAgentSpan } from "@maple/domain/gen-ai"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { CH } from "@maple/query-engine"
import * as Integrations from "@maple/query-engine-integrations"
import { Array as Arr, Effect, Option, Record as Rec } from "effect"

type SpanRow = Integrations.AiSessionSpansOutput
type Events = Readonly<Record<string, ReadonlyArray<Integrations.AiContentEvent>>>

const keyOf = (row: { readonly traceId: string; readonly spanId: string }) =>
	Integrations.contentEventKey(row.traceId, row.spanId)

const carriesContent = (events: ReadonlyArray<Integrations.AiContentEvent> | undefined): boolean =>
	events !== undefined && !Rec.isEmptyRecord(Integrations.contentAttributesOf(events))

const idsOf = (rows: ReadonlyArray<SpanRow>): Integrations.AiContentEventsOpts => ({
	spans: Arr.map(rows, (row) => ({ traceId: row.traceId, spanId: row.spanId })),
})

const readEvents = Effect.fn("AiSessionReads.contentEvents")(function* (
	tenant: TenantContext,
	lacking: ReadonlyArray<SpanRow>,
	windows: Option.Option.Value<ReturnType<typeof Integrations.contentEventWindows>>,
) {
	const warehouse = yield* WarehouseQueryService
	const spanRows = yield* warehouse.compiledQueryBounded(
		tenant,
		CH.compile(
			Integrations.aiSpanContentEventsQuery(idsOf(lacking)),
			{ orgId: tenant.orgId, ...windows.spans },
			{ rowSchema: Integrations.aiSpanContentEventsRowSchema },
		),
		{
			profile: "list",
			context: "aiSpanContentEvents",
			responseLimits: { maxRows: lacking.length, maxBytes: MAX_AI_SESSION_SPANS_RESPONSE_BYTES },
		},
	)
	const fromSpans: Events = Rec.filter(
		Rec.fromEntries(Arr.map(spanRows, (row) => [keyOf(row), Integrations.spanContentEvents(row)])),
		carriesContent,
	)
	// Only the spans whose own events held no prompt or reply are looked up in the logs. One that
	// held system instructions alone is looked up too, and keeps them whatever the logs answer.
	const remaining = Arr.filter(
		lacking,
		(row) => !Integrations.holdsConversation(fromSpans[keyOf(row)] ?? []),
	)
	yield* Effect.annotateCurrentSpan({
		"maple.ai.content_events.spans": lacking.length,
		"maple.ai.content_events.from_span_events": Rec.size(fromSpans),
		"maple.ai.content_events.log_lookups": remaining.length,
	})
	if (remaining.length === 0) return fromSpans
	// A failed or oversized log read costs the log-backed content only, never what the span events held.
	const noLogRows: ReadonlyArray<Integrations.AiLogContentEventsOutput> = []
	const logRows = yield* warehouse
		.compiledQueryBounded(
			tenant,
			CH.compile(
				Integrations.aiLogContentEventsQuery(idsOf(remaining)),
				{ orgId: tenant.orgId, ...windows.logs },
				{ rowSchema: Integrations.aiLogContentEventsRowSchema },
			),
			{
				profile: "list",
				context: "aiLogContentEvents",
				responseLimits: {
					maxRows: Integrations.AI_CONTENT_LOG_MAX_ROWS,
					maxBytes: MAX_AI_SESSION_SPANS_RESPONSE_BYTES,
				},
			},
		)
		.pipe(
			Effect.catch((error) =>
				Effect.logWarning(
					"GenAI content log read failed; spans keep their span events' content",
				).pipe(
					Effect.annotateLogs({ orgId: tenant.orgId, error: error._tag }),
					Effect.andThen(
						Effect.annotateCurrentSpan("maple.ai.content_events.log_read_failed", true),
					),
					Effect.as(noLogRows),
				),
			),
		)
	const fromLogs: Events = Rec.map(Arr.groupBy(logRows, keyOf), (rows) =>
		Arr.map(rows, Integrations.logContentEvent),
	)
	return Rec.union(fromSpans, fromLogs, (spanEvents, logEvents) => [...spanEvents, ...logEvents])
})

/**
 * The page's spans mapped, each model call that holds no content in its attributes filled from its
 * span events or correlated log records. Best effort: a failed or oversized events read leaves the
 * spans as their attributes describe them, which is what the transcript showed before.
 */
export const mapAiSpansWithEventContent = Effect.fn("AiSessionReads.eventContent")(function* (
	tenant: TenantContext,
	page: ReadonlyArray<SpanRow>,
) {
	const pairs = Arr.zip(page, Integrations.mapAiSpans(page))
	const spans = Arr.map(pairs, ([, span]) => span)
	const lacking = Arr.take(
		Arr.flatMap(pairs, ([row, span]) => (Integrations.lacksCapturedContent(span) ? [row] : [])),
		Integrations.AI_CONTENT_EVENT_MAX_SPANS,
	)
	const windows = Integrations.contentEventWindows(lacking)
	if (Option.isNone(windows)) return spans
	const noEvents: Events = {}
	const events = yield* readEvents(tenant, lacking, windows.value).pipe(
		Effect.catch((error) =>
			Effect.logWarning("GenAI content events read failed; spans keep their attributes' content").pipe(
				Effect.annotateLogs({ orgId: tenant.orgId, error: error._tag }),
				Effect.as(noEvents),
			),
		),
	)
	return Arr.map(pairs, ([row, span]): AiAgentSpan =>
		Option.match(Option.fromUndefinedOr(events[keyOf(row)]), {
			onNone: () => span,
			onSome: (found) => Integrations.mapAiSpan(Integrations.withContentEvents(row, found)),
		}),
	)
})
