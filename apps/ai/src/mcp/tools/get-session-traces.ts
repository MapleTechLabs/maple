import { Number as Num, DateTime, Effect, Schema, Array as Arr } from "effect"
import { getSessionTraces } from "@maple/query-engine/observability"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { truncate } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

export function registerGetSessionTracesTool(server: McpToolRegistrar) {
	server.define({
		name: "get_session_traces",
		title: "Get Session Traces",
		description:
			"The backend traces a browser session replay observed (session id from `search_sessions`; not an AI agent session), with the session's client, user and error summary. Use it to jump from a user's session to the requests behind it; `inspect_trace` opens one.",
		parameters: Schema.Struct({
			session_id: P.text("The session id to read (from search_sessions)"),
			limit: P.limit({ default: 50, max: 100, noun: "traces" }),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Loading session traces"],
		handler: Effect.fn("McpTool.getSessionTraces")(function* ({ session_id, limit }) {
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.session.id": session_id,
				"maple.ai.limit": limit,
			})

			const { session, traces, totalTraceCount } = yield* withTenantExecutor(
				getSessionTraces({ sessionId: session_id, limit }),
			).pipe(Effect.catchTags(warehouseToMcpHandlers("get_session_traces")))

			if (!session) {
				return yield* new McpInvalidInputError({
					message: `No browser session ${session_id} found (it may predate replay capture or be outside retention).`,
					parameter: "session_id",
				})
			}
			yield* Effect.annotateCurrentSpan("result.traceCount", traces.length)

			// ClickHouse serializes integer aggregates as JSON strings while Tinybird returns numbers (see
			// the facets handler in `apps/api/src/routes/internal/session-replays.http.ts`); coerce every
			// numeric at the edge.
			return {
				session: {
					sessionId: session.sessionId,
					startTime: DateTime.formatIso(session.startTime),
					endTime: session.endTime === null ? null : DateTime.formatIso(session.endTime),
					durationMs: session.durationMs != null ? session.durationMs : null,
					status: session.status,
					userId: session.userId,
					urlInitial: truncate(session.urlInitial, 256),
					browserName: session.browserName,
					osName: session.osName,
					deviceType: session.deviceType,
					country: session.country,
					serviceName: session.serviceName,
					pageViews: session.pageViews,
					clickCount: session.clickCount,
					errorCount: session.errorCount,
					activeTimeMs: session.activeTimeMs != null ? session.activeTimeMs : null,
					idleTimeMs: session.idleTimeMs != null ? session.idleTimeMs : null,
				},
				totalTraceCount: totalTraceCount,
				traces: Arr.map(traces, (t) => ({
					traceId: t.traceId,
					startTime: DateTime.formatIso(t.startTime),
					durationMs: t.durationMs,
					rootSpanName: t.rootSpanName,
					rootServiceName: t.rootServiceName,
					spanCount: t.spanCount,
					hasError: t.hasError === 1,
				})),
			}
		}),
		render: ({ session, traces, totalTraceCount }) => {
			const device = Arr.join(
				Arr.filter([session.browserName, session.osName, session.deviceType], Boolean),
				" / ",
			)
			const summary = Arr.filter(
				[
					device || "unknown client",
					session.country || undefined,
					session.errorCount > 0 ? `${session.errorCount} errors` : "no errors",
					session.durationMs !== null ? `${Num.round(session.durationMs, 0)}ms total` : undefined,
					session.activeTimeMs !== null
						? `${Num.round(session.activeTimeMs, 0)}ms active`
						: undefined,
					session.idleTimeMs !== null ? `${Num.round(session.idleTimeMs, 0)}ms idle` : undefined,
				],
				(part): part is string => part !== undefined,
			)
			// Drill-down hints: errored traces first, then the rest.
			const ranked = [...traces].sort((a, b) => Num.subtract(Number(b.hasError), Number(a.hasError)))
			return {
				title: `Session ${session.sessionId}`,
				scope: [
					["Entry URL", session.urlInitial ? truncate(session.urlInitial, 120) : undefined],
					["User", session.userId || undefined],
				],
				...(traces.length === 0
					? { empty: { message: "This session observed no backend traces." } }
					: undefined),
				blocks: [
					doc.text(Arr.join(summary, " · ")),
					...(traces.length === 0
						? []
						: [
								doc.heading("Backend traces"),
								doc.table(
									["Trace ID", "Root span", "Service", "Duration", "Error", "Spans"],
									Arr.map(traces, (t) => [
										t.traceId,
										truncate(t.rootSpanName || "—", 40),
										truncate(t.rootServiceName || "—", 30),
										`${Num.round(t.durationMs, 0)}ms`,
										t.hasError ? "✕" : "",
										String(t.spanCount),
									]),
								),
							]),
				],
				...(totalTraceCount > traces.length
					? { truncation: { shown: traces.length, total: totalTraceCount, noun: "traces" } }
					: undefined),
				next: Arr.map(ranked.slice(0, 3), (t) =>
					doc.next(
						"inspect_trace",
						{ trace_id: t.traceId, timestamp: t.startTime },
						`${t.hasError ? "errored " : ""}${t.rootSpanName || "trace"} in ${t.rootServiceName || "?"}`,
					),
				),
			}
		},
	})
}
