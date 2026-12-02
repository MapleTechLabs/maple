// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The MCP consent screen over fake requests, for the lab: nothing is approved and the lab stays put. */
import { Component } from "@effect/ui"
import { Effect } from "effect"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { LeaveForUrl } from "../workspace"
import { DecideMcpAuthorization, InspectMcpAuthorization, McpAuthorizeMessage } from "./messages"
import { McpAuthorizePageNoDeps } from "./McpAuthorizePage"

/** The inspect never answers, finds a pending request, an already used one, or fails. */
export type FixtureInspect = "loading" | "pending" | "used" | "invalid"

const INFO = {
	clientName: "Claude",
	returnsTo: "claude.ai",
	expiresAtLabel: "12:10:00 PM",
}

const inspectOf = (inspect: FixtureInspect) => {
	switch (inspect) {
		case "loading":
			return Effect.never
		case "pending":
		case "used":
			return Effect.succeed(
				McpAuthorizeMessage.SucceededInspectMcpAuthorization({
					info: INFO,
					isPending: inspect === "pending",
				}),
			)
		case "invalid":
			return Effect.succeed(
				McpAuthorizeMessage.FailedInspectMcpAuthorization({
					message: "This MCP authorization request is invalid or expired.",
				}),
			)
	}
}

/** A decision stays redirecting (`isRefused`: the API refuses it instead). */
export const mcpAuthorizeFixturePage = (inspect: FixtureInspect, isRefused: boolean) =>
	McpAuthorizePageNoDeps.pipe(
		Component.provide([
			InspectMcpAuthorization.toLayer(() => inspectOf(inspect)),
			DecideMcpAuthorization.toLayer(() =>
				isRefused
					? Effect.succeed(
							McpAuthorizeMessage.FailedDecideMcpAuthorization({
								message: "This authorization request has already been used.",
							}),
						)
					: Effect.never,
			),
			LeaveForUrl.toLayer(() => Effect.void),
			SwitchOrganization.toLayer(() => Effect.never),
			CreateOrganization.toLayer(() => Effect.never),
		]),
	)
