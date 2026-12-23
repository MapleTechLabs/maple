/**
 * The Local session page's Model, messages and reads (`LocalSessionDetailPage.ts` draws it): one
 * browser session's metadata, its distilled event transcript and its correlated backend traces.
 */
import { Command, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as CH from "@maple/query-engine/ch"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { CopyButtonMessage, CopyButtonModel } from "@maple/views/kit/CopyButton"
import { Array as Arr, Duration, Effect, Option, Schema, String as Str } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { queryFirstRow, queryRows } from "../../data/local-query"
import { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { SessionDetail, SessionTrace, TranscriptEvent } from "./model"

export { SessionDetail, SessionTrace, TranscriptEvent }

export const LocalSessionDetailModel = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The session id's copy button. */
	copy: CopyButtonModel,
})
export type LocalSessionDetailModel = typeof LocalSessionDetailModel.Type

export const initialLocalSessionDetailModel: LocalSessionDetailModel = {
	refreshVersion: 0,
	isReloading: false,
	copy: { status: "idle", generation: 0 },
}

export const LocalSessionDetailMessage = UiSchema.TaggedEnum({
	ClickedBack: {},
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetryDetail: {},
	GotCopy: { message: CopyButtonMessage },
})
export type LocalSessionDetailMessage = typeof LocalSessionDetailMessage.Type

/** Every read of the page; Refresh invalidates it. */
export const SessionDetailTag = Query.Tag("local-session-detail")

const common = { error: LoadFailure, staleTime: Duration.infinity, tags: [SessionDetailTag] } as const

const withHttp = <A, E>(http: HttpClient.HttpClient, effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
	Effect.provideService(effect, HttpClient.HttpClient, http)

/** Finalized metadata for one session (latest ReplacingMergeTree version), or null. */
export class ReadLocalSession extends Query.Service<ReadLocalSession>()("local/ReadSession", {
	args: { sessionId: Schema.String, apiBase: Schema.String },
	success: Schema.NullOr(SessionDetail),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) =>
				({ sessionId, apiBase }: { readonly sessionId: string; readonly apiBase: string }) =>
					withHttp(
						http,
						Effect.map(
							queryFirstRow(
								CH.compile(CH.getSessionReplayQuery(), { orgId: LOCAL_ORG_ID, sessionId }),
								apiBase,
							),
							Option.match({
								onNone: () => null,
								onSome: (session): SessionDetail => ({
									sessionId: session.sessionId,
									startTime: session.startTime,
									durationMs: session.durationMs,
									status: session.status,
									lastActivityAt: session.lastActivityAt,
									userId: session.userId,
									userName: session.userName,
									userEmail: session.userEmail,
									urlInitial: session.urlInitial,
									userAgent: session.userAgent,
									browserName: session.browserName,
									osName: session.osName,
									deviceType: session.deviceType,
									serviceName: session.serviceName,
									pageViews: session.pageViews,
									clickCount: session.clickCount,
									errorCount: session.errorCount,
									traceIds: session.traceIds,
								}),
							}),
						),
					),
		),
	)
}

/** The most events one transcript shows; the page says so when a session has as many. */
export const TRANSCRIPT_LIMIT = 1_000

/** The distilled event transcript (navigation, click, console, network, error). */
export class ReadLocalSessionTranscript extends Query.Service<ReadLocalSessionTranscript>()(
	"local/ReadSessionTranscript",
	{
		args: { sessionId: Schema.String, apiBase: Schema.String },
		success: Schema.Array(TranscriptEvent),
		...common,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) =>
				({ sessionId, apiBase }: { readonly sessionId: string; readonly apiBase: string }) =>
					withHttp(
						http,
						Effect.map(
							queryRows(
								CH.compile(CH.sessionTranscriptQuery({ limit: TRANSCRIPT_LIMIT }), {
									orgId: LOCAL_ORG_ID,
									sessionId,
								}),
								apiBase,
							),
							(rows) =>
								Arr.map(rows, (row): TranscriptEvent => ({
									timestamp: row.timestamp,
									seq: row.seq,
									type: row.type,
									url: row.url,
									level: row.level,
									message: row.message,
									targetSelector: row.targetSelector,
									targetText: row.targetText,
									netMethod: row.netMethod,
									netUrl: row.netUrl,
									netStatus: row.netStatus,
									netDurationMs: row.netDurationMs,
									errorStack: row.errorStack,
								})),
						),
					),
		),
	)
}

/** Per-trace summaries for the session's correlated backend traces. */
export class ReadLocalSessionTraces extends Query.Service<ReadLocalSessionTraces>()(
	"local/ReadSessionTraces",
	{
		args: { traceIds: Schema.Array(Schema.String), apiBase: Schema.String },
		success: Schema.Array(SessionTrace),
		...common,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) =>
				({
					traceIds,
					apiBase,
				}: {
					readonly traceIds: ReadonlyArray<string>
					readonly apiBase: string
				}) =>
					withHttp(
						http,
						Effect.map(
							queryRows(
								CH.compile(CH.sessionTraceSummariesQuery({ traceIds }), {
									orgId: LOCAL_ORG_ID,
								}),
								apiBase,
							),
							(rows) =>
								Arr.map(rows, (row): SessionTrace => ({
									traceId: row.traceId,
									durationMs: row.durationMs,
									rootSpanName: row.rootSpanName,
									rootServiceName: row.rootServiceName,
									spanCount: row.spanCount,
									hasError: row.hasError,
								})),
						),
					),
		),
	)
}

export class RefreshSessionDetail extends Command.Service<RefreshSessionDetail>()(
	"local/RefreshSessionDetail",
	{
		invalidates: () => [SessionDetailTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteSessionDetailReloadSpin = Command.make(
	"local/CompleteSessionDetailReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalSessionDetailMessage.CompletedReloadSpin({ version })),
)

/** The session id from `/sessions/<id>`. */
export const sessionIdOf = (props: NativePageProps): string =>
	decodeURIComponent(Str.replace(/^\/sessions\//, "")(props.context.location.path))

export const LocalSessionDetailDef = Html.component({
	name: "LocalSessionDetailPage",
	props: NativePageProps,
	model: LocalSessionDetailModel,
	message: LocalSessionDetailMessage,
	queries: {
		// The clock for "live" and "started 3m ago"; Refresh reads it again.
		clock: {
			query: ResolveLocalWindow,
			args: ({ model }) => ({ range: "1h", refreshVersion: model.refreshVersion }),
		},
		detail: {
			query: ReadLocalSession,
			args: ({ props }) => ({ sessionId: sessionIdOf(props), apiBase: props.context.env.apiBase }),
		},
		transcript: {
			query: ReadLocalSessionTranscript,
			args: ({ props }) => ({ sessionId: sessionIdOf(props), apiBase: props.context.env.apiBase }),
		},
		// Only once the detail lists some.
		traces: {
			query: ReadLocalSessionTraces,
			args: ({ props, queries }) => {
				const ids = Option.match(
					Option.flatMap(AsyncResult.value(queries.detail), Option.fromNullishOr),
					{
						onNone: () => [],
						onSome: (detail) => detail.traceIds,
					},
				)
				return ids.length === 0 ? undefined : { traceIds: ids, apiBase: props.context.env.apiBase }
			},
		},
	},
})

export const localSessionDetailDataLayers = [
	ResolveLocalWindow.layer,
	ReadLocalSession.layer,
	ReadLocalSessionTranscript.layer,
	ReadLocalSessionTraces.layer,
	RefreshSessionDetail.layer,
] as const
