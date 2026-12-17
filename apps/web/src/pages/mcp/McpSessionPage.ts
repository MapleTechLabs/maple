// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/mcp-servers/$service/sessions/$sessionId`: one session's requests. Route changes arrive as props. */
import { Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Number as Num, Schema, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../route"
import { McpServersSearch } from "../../route/search"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { DetailTitle } from "../../kit/DetailHeader"
import { GetMcpSession, ResolveMcpWindow, type SessionArgs } from "../../queries/mcp"
import { RefreshMcp, reloadSpin, TimeMessages } from "./messages"
import { ClockStamp, joinParts, matchRead, resultFor, type Segment, TimeActions } from "./Parts"
import { sessionCalls } from "./sessions-data"
import { SessionBody } from "./SessionsView"
import {
	DEFAULT_MCP_PRESET,
	hrefOfView,
	type Search,
	SERVERS_CRUMB,
	serverCrumb,
	userHref,
	widenedSearch,
	widenLabel,
	windowArgs,
	windowPhrase,
	windowWordsOf,
} from "./shared"
import { ServerError, ServerLoading, SessionNotFound } from "./States"

export const McpSessionProps = nativePageProps({
	service: Schema.String,
	sessionId: Schema.String,
	search: McpServersSearch,
})
export type McpSessionProps = typeof McpSessionProps.Type

export const McpSessionMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ClickedWiden: {},
	ClickedOpenTrace: { traceId: Schema.String },
	ClickedOpenAgentSession: { sessionId: Schema.String },
	ClickedOpenTool: { tool: Schema.String },
})
export type McpSessionMessage = typeof McpSessionMessage.Type

export const CompleteMcpSessionReloadSpin = reloadSpin("mcp/session/CompleteReloadSpin", (version) =>
	McpSessionMessage.CompletedReloadSpin({ version }),
)

const Model = Schema.Struct({ refreshVersion: Schema.Number, isReloading: Schema.Boolean })

/** The session read's inputs, in the Foldkit hub's key order. */
export const sessionArgs = (
	orgId: string,
	service: string,
	sessionId: string,
	window: Parameters<typeof windowArgs>[0],
): SessionArgs => ({ orgId, ...windowArgs(window), service, sessionId })

/** A user session's id is a key the page reads back, not a name to show. */
export const sessionCrumbLabel = (sessionId: string) =>
	Str.startsWith("user:")(sessionId) ? "User session" : sessionId

const McpSessionDef = Html.component({
	name: "McpSessionPage",
	props: McpSessionProps,
	model: Model,
	message: McpSessionMessage,
	queries: {
		window: {
			query: ResolveMcpWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_MCP_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		session: {
			query: GetMcpSession,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? sessionArgs(
							props.context.orgId,
							props.service,
							props.sessionId,
							queries.window.value.window,
						)
					: undefined,
		},
	},
})

const navigateTo = (props: McpSessionProps, search: Search) =>
	Navigate.make({
		url: hrefOfView({ _tag: "Session", service: props.service, sessionId: props.sessionId }, search),
		isReplace: false,
	})

/** The session's tool calls, as "the first" ones when the read was cut. */
const callCountText = (calls: number, isTruncated: boolean): string =>
	`${isTruncated ? "the first " : ""}${calls.toLocaleString()} ${calls === 1 ? "tool call" : "tool calls"}`

export const McpSessionPageNoDeps = McpSessionDef.make({
	init: ($) => $.set({ refreshVersion: 0, isReloading: false }),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMcp.make({}))
				.run(CompleteMcpSessionReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo($.props, {
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_MCP_PRESET,
				}),
			),
		PickedTimeRange: ($, { patch }) => $.run(navigateTo($.props, { ...$.props.search, ...patch })),
		RejectedTimeRange: ($) => $.model,
		ClickedWiden: ($) => {
			const window = AsyncResult.isSuccess($.queries.window) ? $.queries.window.value.window : null
			const search = widenedSearch(window, $.props.search)
			return search === undefined ? $.model : $.run(navigateTo($.props, search))
		},
		ClickedOpenTrace: ($, { traceId }) =>
			$.run(Navigate.make({ url: hrefOf(AppRoute.Trace({ traceId, search: {} })), isReplace: false })),
		ClickedOpenAgentSession: ($, { sessionId }) =>
			$.run(
				Navigate.make({
					url: hrefOf(AppRoute.AgentSession({ sessionId, search: {} })),
					isReplace: false,
				}),
			),
		ClickedOpenTool: ($, { tool }) =>
			$.run(
				Navigate.make({
					url: hrefOfView(
						{ _tag: "Tool", service: $.props.service, tool },
						{ ...$.props.search, q: undefined, metric: undefined, identity: undefined },
					),
					isReplace: false,
				}),
			),
		Ignored: ($) => $.model,
	},
	subscriptions: ($) => {
		const server = serverCrumb($.props.service)
		return [
			reportBreadcrumbs([
				SERVERS_CRUMB,
				server,
				{ label: "Sessions", href: `${server.href}/sessions` },
				{ label: sessionCrumbLabel($.props.sessionId) },
			]),
		]
	},
	view: (h, model) => {
		const { search, context, service, sessionId } = h.props
		const { queries } = h
		const timeZone = context.timeZone
		const resolved = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
		const nowMs = resolved?.nowMs ?? 0
		const window = windowWordsOf(search, resolved?.window ?? null)
		const session = resultFor(
			queries.session,
			(value) => value.service === service && value.sessionId === sessionId,
		)
		const data = AsyncResult.isSuccess(session) ? session.value : undefined
		const first = data?.requests[0]
		const userLabel = data?.userName ?? data?.user ?? undefined
		const isUserSession = data?.source === "user"
		// A user session's id is a key the page reads back: until its read lands, it is just "User session".
		const title =
			isUserSession && userLabel !== undefined
				? `${userLabel} on ${data.client}`
				: data === undefined && Str.startsWith("user:")(sessionId)
					? "User session"
					: sessionId
		const description: ReadonlyArray<Segment<McpSessionMessage>> =
			data === undefined || first === undefined
				? [`MCP session on ${service}`]
				: joinParts([
						...(isUserSession
							? ["User session, no session id: split after 30 idle minutes"]
							: [data.client, ...(userLabel === undefined ? [] : [userLabel])]),
						callCountText(sessionCalls(data.requests).length, data.isTruncated),
						h.span.children("started ", ClockStamp(h, first.timeMs, timeZone, nowMs)),
						...(data.protocolVersion === "" ? [] : [`MCP ${data.protocolVersion}`]),
					])
		const widenText = widenLabel(resolved?.window ?? null, search)
		const body = matchRead<NonNullable<typeof data>, View.Content<McpSessionMessage>>(session, {
			onEmpty: () => ServerLoading(h),
			onFailure: (failure) =>
				ServerError(h, {
					failure,
					onRetry: McpSessionMessage.ClickedReload(),
					title: "Couldn't load this MCP session",
				}),
			onData: (response) =>
				window === undefined
					? ServerLoading(h)
					: response.requests.length === 0
						? SessionNotFound(h, {
								service,
								window: windowPhrase(window),
								widen: Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(widenText), (widenText) => ({
										onWiden: McpSessionMessage.ClickedWiden(),
										label: widenText,
									})),
								),
							})
						: SessionBody(h, response, {
								onOpenTrace: (traceId) => McpSessionMessage.ClickedOpenTrace({ traceId }),
								onOpenAgentSession: (id) =>
									McpSessionMessage.ClickedOpenAgentSession({ sessionId: id }),
								onOpenTool: (tool) => McpSessionMessage.ClickedOpenTool({ tool }),
								timeZone,
							}),
		})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: DetailTitle(h, {
						kind: ["MCP session"],
						title: [title],
						mono: true,
						description,
						meta:
							data === undefined || data.user === null
								? []
								: [
										LinkButton(
											h,
											{
												variant: "link",
												size: "xs",
												className: "h-auto self-start p-0",
												href: userHref(data.user, search),
											},
											[
												Icon(h, "UserIcon", { size: 12 }),
												`View user ${userLabel ?? data.user}`,
											],
										),
									],
					}),
					actions: TimeActions(h, {
						search,
						window: resolved?.window ?? null,
						isReloading: model.isReloading,
						onReset: McpSessionMessage.ClickedResetTimeRange(),
						onReload: McpSessionMessage.ClickedReload(),
						onPicked: (patch) => McpSessionMessage.PickedTimeRange({ patch }),
						onRejected: McpSessionMessage.RejectedTimeRange(),
					}),
					scrollClassName: "p-0",
				},
				[body],
			),
		)
	},
})

export const mcpSessionLayers = [
	ResolveMcpWindow.layer,
	GetMcpSession.layer,
	RefreshMcp.layer,
	...appRequestsLayer,
] as const

export const McpSessionPage = McpSessionPageNoDeps.pipe(Component.provide(mcpSessionLayers))
