// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/mcp-authorize`'s states and messages, and the reads and writes that answer them. */
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { endpointMessage, localeTimeOf } from "../../../../page/onboarding/request"
import { MapleApiClient } from "../../../../platform/api-clients"

export const AuthorizationInfo = Schema.Struct({
	clientName: Schema.String,
	/** The redirect's host, or `scheme:path` for a custom scheme. */
	returnsTo: Schema.String,
	expiresAtLabel: Schema.String,
})
export type AuthorizationInfo = typeof AuthorizationInfo.Type

export const McpAuthorizeState = UiSchema.TaggedEnum({
	Loading: {},
	Ready: { info: AuthorizationInfo },
	Redirecting: {},
	Failed: { message: Schema.String },
})
export type McpAuthorizeState = typeof McpAuthorizeState.Type

export const Decision = Schema.Literals(["approve", "deny"])
export type Decision = typeof Decision.Type

export const McpAuthorizeMessage = UiSchema.TaggedEnum({
	SucceededInspectMcpAuthorization: { info: AuthorizationInfo, isPending: Schema.Boolean },
	FailedInspectMcpAuthorization: { message: Schema.String },
	ClickedDecision: { action: Decision },
	SucceededDecideMcpAuthorization: { redirectUri: Schema.String },
	FailedDecideMcpAuthorization: { message: Schema.String },
})
export type McpAuthorizeMessage = typeof McpAuthorizeMessage.Type

/** Custom schemes (`cursor://...`) have an empty host, so those show `scheme:path`. */
export const redirectTarget = (uri: string): string => {
	if (!URL.canParse(uri)) return uri
	const url = new URL(uri)
	return url.host === "" ? `${url.protocol}${url.pathname}` : url.host
}

/** `GET /api/auth/mcp/oauth/authorization/:requestId`. */
export class InspectMcpAuthorization extends Command.Service<InspectMcpAuthorization>()(
	"onboarding/InspectMcpAuthorization",
	{ args: { requestId: Schema.String }, success: McpAuthorizeMessage },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			return ({ requestId }) =>
				Effect.gen(function* () {
					const response = yield* client.authSession.mcpOAuthAuthorizationInspect({
						params: { requestId },
					})
					const expiresAtLabel = yield* localeTimeOf(response.expiresAt)
					const returnsTo = yield* Effect.sync(() => redirectTarget(response.redirectUri))
					return McpAuthorizeMessage.SucceededInspectMcpAuthorization({
						info: { clientName: response.clientName, returnsTo, expiresAtLabel },
						isPending: response.status === "pending",
					})
				}).pipe(
					Effect.catch((error) =>
						Effect.succeed(
							McpAuthorizeMessage.FailedInspectMcpAuthorization({
								message: endpointMessage(
									error,
									"This MCP authorization request is invalid or expired.",
								),
							}),
						),
					),
				)
		}),
	)
}

/** `POST .../approve|deny`, answered with where to send the user. */
export class DecideMcpAuthorization extends Command.Service<DecideMcpAuthorization>()(
	"onboarding/DecideMcpAuthorization",
	{ args: { requestId: Schema.String, action: Decision }, success: McpAuthorizeMessage },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			return ({ requestId, action }) =>
				(action === "approve"
					? client.authSession.mcpOAuthAuthorizationApprove({ params: { requestId } })
					: client.authSession.mcpOAuthAuthorizationDeny({ params: { requestId } })
				).pipe(
					Effect.map((result) =>
						McpAuthorizeMessage.SucceededDecideMcpAuthorization({
							redirectUri: result.redirectUri,
						}),
					),
					Effect.catch((error) =>
						Effect.succeed(
							McpAuthorizeMessage.FailedDecideMcpAuthorization({
								message: endpointMessage(error, `Unable to ${action} MCP access.`),
							}),
						),
					),
				)
		}),
	)
}
