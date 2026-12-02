// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/mcp-authorize`: OAuth consent for an MCP client. Not an island yet: the Foldkit root draws
 * `page/onboarding/mcp-authorize` outside the shell for a signed-in session with an org; the root swap
 * mounts this component on entry (see `docs/effect-ui-migration.md`, "Onboarding screens").
 */
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Schema } from "effect"
import { AuthDescription, AuthLayout, AuthTitle } from "../../../kit/AuthLayout"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { LeaveForUrl, Workspace, WorkspaceView } from "../workspace"
import {
	type AuthorizationInfo,
	DecideMcpAuthorization,
	InspectMcpAuthorization,
	McpAuthorizeMessage,
	McpAuthorizeState,
} from "./messages"

export const McpAuthorizeProps = Schema.Struct({
	/** The route's `request_id`; missing or empty is an incomplete link. */
	requestId: Schema.optional(Schema.String),
	workspace: Workspace,
})
export type McpAuthorizeProps = typeof McpAuthorizeProps.Type

export const McpAuthorizeModel = Schema.Struct({
	requestId: Schema.NullOr(Schema.String),
	state: McpAuthorizeState,
})
export type McpAuthorizeModel = typeof McpAuthorizeModel.Type

type H = Html.H<McpAuthorizeMessage>

const Status = (h: H, text: string) =>
	h.p.attrs({ role: "status", class: "py-8 text-center text-sm text-muted-foreground" }).children(text)

const Failure = (h: H, message: string) =>
	h.div
		.class("space-y-3")
		.children(
			Alert(h, { variant: "crit", role: "alert" }).children(
				Icon(h, "CircleWarningIcon", { size: 16 }),
				AlertDescription(h, "text-destructive").children(message),
			),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Return to your MCP client and start the connection again.",
			),
		)

const Muted = <const C extends ReadonlyArray<string>>(h: H, className: string, children: C) =>
	h.p.class(`${className} text-muted-foreground`).children(children)

const Ready = (h: H, info: AuthorizationInfo, workspace: Workspace) =>
	h.div.class("space-y-4").children(
		h.div.class("space-y-1 border border-border bg-surface-sunken p-3").children(
			Muted(h, "text-xs", ["Requesting client"]),
			h.p
				.attrs({ class: "line-clamp-2 font-medium [overflow-wrap:anywhere]", title: info.clientName })
				.children(info.clientName),
			Muted(h, "text-3xs", ["Name provided by the app"]),
			HStack(h, {
				gap: "1",
				align: "stretch",
				shrink: true,
				className: typographyClass({ size: "xs", tone: "muted" }),
			}).children(
				h.span.class("shrink-0").children("Returns to"),
				MiddleTruncate(h, { text: info.returnsTo, tail: 16 }),
			),
			Muted(h, "text-xs", ["Expires at ", info.expiresAtLabel]),
		),
		WorkspaceView(h, workspace),
		h.div
			.class("space-y-1 text-sm text-muted-foreground")
			.children(
				h.p("This grants the client permission to:"),
				h.ul
					.class("list-disc space-y-1 pl-5")
					.children(
						h.li("Search and inspect telemetry through Maple MCP tools"),
						h.li("Act with your current role in this workspace"),
					),
			),
		HStack(h, { gap: "2", align: "stretch" }).children(
			Button(h, { variant: "outline", className: "flex-1" }, ["Deny"]).on(
				"click",
				McpAuthorizeMessage.ClickedDecision({ action: "deny" }),
			),
			Button(h, { className: "flex-1" }, ["Approve"]).on(
				"click",
				McpAuthorizeMessage.ClickedDecision({ action: "approve" }),
			),
		),
	)

const StateView = (h: H, state: McpAuthorizeState, workspace: Workspace) =>
	McpAuthorizeState.match(state, {
		Loading: () => Status(h, "Checking authorization…"),
		Redirecting: () => Status(h, "Returning to your MCP client…"),
		Failed: ({ message }) => Failure(h, message),
		Ready: ({ info }) => Ready(h, info, workspace),
	})

/** The consent card for a Model and the session's workspace. */
export const McpAuthorizeView = (h: H, model: McpAuthorizeModel, workspace: Workspace) =>
	AuthLayout(h, "max-w-md", [
		h.div
			.class("space-y-5")
			.children(
				h.div(
					AuthTitle(h, ["Authorize Maple MCP"]),
					AuthDescription(h, ["Connect an AI client to your Maple observability workspace."]),
				),
				StateView(h, model.state, workspace),
			),
	])

const failed = (message: string) => McpAuthorizeState.Failed({ message })

const McpAuthorizeDef = Html.component({
	name: "McpAuthorizePage",
	props: McpAuthorizeProps,
	model: McpAuthorizeModel,
	message: McpAuthorizeMessage,
})

/** The screen with no requests wired: tests, labs and parity renders give its Commands fakes. */
export const McpAuthorizePageNoDeps = McpAuthorizeDef.make({
	// An incomplete link fails at once; otherwise the request is inspected.
	init: ($) => {
		const requestId =
			$.props.requestId === undefined || $.props.requestId === "" ? null : $.props.requestId
		return requestId === null
			? $.set({ requestId, state: failed("This authorization link is incomplete.") })
			: $.set({ requestId, state: McpAuthorizeState.Loading() }).run(
					InspectMcpAuthorization.make({ requestId }),
				)
	},
	update: {
		SucceededInspectMcpAuthorization: ($, { info, isPending }) =>
			$.model.state._tag !== "Loading"
				? $.model
				: $.evolve({
						state: isPending
							? McpAuthorizeState.Ready({ info })
							: failed("This authorization request has already been used."),
					}),
		FailedInspectMcpAuthorization: ($, { message }) =>
			$.model.state._tag === "Loading" ? $.evolve({ state: failed(message) }) : $.model,
		// The in-flight guard: one decision, taken from the ready card.
		ClickedDecision: ($, { action }) =>
			$.model.requestId !== null && $.model.state._tag === "Ready"
				? $.evolve({ state: McpAuthorizeState.Redirecting() }).run(
						DecideMcpAuthorization.make({ requestId: $.model.requestId, action }),
					)
				: $.model,
		SucceededDecideMcpAuthorization: ($, { redirectUri }) =>
			$.run(LeaveForUrl.make({ url: redirectUri })),
		FailedDecideMcpAuthorization: ($, { message }) => $.evolve({ state: failed(message) }),
	},
	view: (h, model) => McpAuthorizeView(h, model, h.props.workspace),
})

/** The screen with the API, the redirect and the Clerk switcher's Commands. */
export const McpAuthorizePage = McpAuthorizePageNoDeps.pipe(
	Component.provide([
		InspectMcpAuthorization.layer,
		DecideMcpAuthorization.layer,
		LeaveForUrl.layer,
		SwitchOrganization.layer,
		CreateOrganization.layer,
	]),
)
