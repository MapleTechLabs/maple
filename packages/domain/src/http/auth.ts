import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import { OrgId, UserId } from "@maple/primitives"
import {
	Authorization,
	SessionAuthorization,
	SessionTenantResponse,
	UnauthorizedError,
} from "./current-tenant"
import { EndpointAccess, requires } from "./endpoint-access"
import { PublicProduct } from "../product"

export class CliDeviceStartRequest extends Schema.Class<CliDeviceStartRequest>("CliDeviceStartRequest")({
	deviceName: Schema.String,
}) {}

export class CliDeviceStartResponse extends Schema.Class<CliDeviceStartResponse>("CliDeviceStartResponse")({
	deviceCode: Schema.String,
	userCode: Schema.String,
	verificationUri: Schema.String,
	verificationUriComplete: Schema.String,
	expiresIn: Schema.Number,
	interval: Schema.Number,
}) {}

export class CliDevicePollRequest extends Schema.Class<CliDevicePollRequest>("CliDevicePollRequest")({
	deviceCode: Schema.String,
}) {}

export class CliDevicePendingResponse extends Schema.Class<CliDevicePendingResponse>(
	"CliDevicePendingResponse",
)({
	status: Schema.Literal("pending"),
	interval: Schema.Number,
}) {}

export class CliDeviceCompleteResponse extends Schema.Class<CliDeviceCompleteResponse>(
	"CliDeviceCompleteResponse",
)({
	status: Schema.Literal("complete"),
	token: Schema.String,
	orgId: OrgId,
	userId: UserId,
}) {}

export class CliDeviceDeniedResponse extends Schema.Class<CliDeviceDeniedResponse>("CliDeviceDeniedResponse")(
	{
		status: Schema.Literal("denied"),
	},
) {}

export class CliDeviceExpiredResponse extends Schema.Class<CliDeviceExpiredResponse>(
	"CliDeviceExpiredResponse",
)({
	status: Schema.Literal("expired"),
}) {}

export const CliDevicePollResponse = Schema.Union([
	CliDevicePendingResponse,
	CliDeviceCompleteResponse,
	CliDeviceDeniedResponse,
	CliDeviceExpiredResponse,
])

export class CliDeviceInfoResponse extends Schema.Class<CliDeviceInfoResponse>("CliDeviceInfoResponse")({
	userCode: Schema.String,
	deviceName: Schema.String,
	expiresAt: Schema.String,
	status: Schema.Literals(["pending", "approved", "denied", "complete"]),
}) {}

export class CliDeviceActionResponse extends Schema.Class<CliDeviceActionResponse>("CliDeviceActionResponse")(
	{
		status: Schema.Literals(["approved", "denied", "revoked"]),
	},
) {}

export class CliDeviceNotFoundError extends Schema.TaggedError<CliDeviceNotFoundError>()(
	"@maple/http/errors/CliDeviceNotFoundError",
	{ message: Schema.String },
	{ httpApiStatus: 404 },
) {}

export class CliDeviceExpiredError extends Schema.TaggedError<CliDeviceExpiredError>()(
	"@maple/http/errors/CliDeviceExpiredError",
	{ message: Schema.String },
	{ httpApiStatus: 410 },
) {}

export class CliDeviceConflictError extends Schema.TaggedError<CliDeviceConflictError>()(
	"@maple/http/errors/CliDeviceConflictError",
	{ message: Schema.String },
	{ httpApiStatus: 409 },
) {}

export class CliDevicePersistenceError extends Schema.TaggedError<CliDevicePersistenceError>()(
	"@maple/http/errors/CliDevicePersistenceError",
	{ message: Schema.String },
	{ httpApiStatus: 503 },
) {}

export class CliDeviceRateLimitError extends Schema.TaggedError<CliDeviceRateLimitError>()(
	"@maple/http/errors/CliDeviceRateLimitError",
	{ message: Schema.String },
	{ httpApiStatus: 429 },
) {}

export class McpOAuthAuthorizationInfoResponse extends Schema.Class<McpOAuthAuthorizationInfoResponse>(
	"McpOAuthAuthorizationInfoResponse",
)({
	clientName: Schema.String,
	redirectUri: Schema.String,
	resource: Schema.String,
	scopes: Schema.Array(Schema.String),
	expiresAt: Schema.String,
	status: Schema.Literals(["pending", "approved", "denied", "used"]),
}) {}

export class McpOAuthAuthorizationActionResponse extends Schema.Class<McpOAuthAuthorizationActionResponse>(
	"McpOAuthAuthorizationActionResponse",
)({
	status: Schema.Literals(["approved", "denied"]),
	redirectUri: Schema.String,
}) {}

export class McpOAuthAuthorizationNotFoundError extends Schema.TaggedError<McpOAuthAuthorizationNotFoundError>()(
	"@maple/http/errors/McpOAuthAuthorizationNotFoundError",
	{ message: Schema.String },
	{ httpApiStatus: 404 },
) {}

export class McpOAuthAuthorizationExpiredError extends Schema.TaggedError<McpOAuthAuthorizationExpiredError>()(
	"@maple/http/errors/McpOAuthAuthorizationExpiredError",
	{ message: Schema.String },
	{ httpApiStatus: 410 },
) {}

export class McpOAuthAuthorizationConflictError extends Schema.TaggedError<McpOAuthAuthorizationConflictError>()(
	"@maple/http/errors/McpOAuthAuthorizationConflictError",
	{ message: Schema.String },
	{ httpApiStatus: 409 },
) {}

export class McpOAuthPersistenceError extends Schema.TaggedError<McpOAuthPersistenceError>()(
	"@maple/http/errors/McpOAuthPersistenceError",
	{ message: Schema.String },
	{ httpApiStatus: 503 },
) {}

export class SelfHostedLoginRequest extends Schema.Class<SelfHostedLoginRequest>("SelfHostedLoginRequest")({
	password: Schema.String,
}) {}

/**
 * `expiresAt` is when THIS token stops verifying; `sessionExpiresAt` is when the
 * login behind it can no longer be renewed and the root password is required
 * again. Both are epoch millis (the repo-wide wire convention) even though the
 * JWT claims they derive from are RFC 7519 seconds — the conversion belongs at
 * this boundary, not in every client. A client renews before `expiresAt` and
 * sends the operator back to the login screen at `sessionExpiresAt`.
 */
export class SelfHostedLoginResponse extends Schema.Class<SelfHostedLoginResponse>("SelfHostedLoginResponse")(
	{
		token: Schema.String,
		orgId: OrgId,
		userId: UserId,
		expiresAt: Schema.Number,
		sessionExpiresAt: Schema.Number,
	},
) {}

export class SelfHostedAuthDisabledError extends Schema.TaggedError<SelfHostedAuthDisabledError>()(
	"@maple/http/errors/SelfHostedAuthDisabledError",
	{
		message: Schema.String,
	},
	{ httpApiStatus: 400 },
) {}

export class SelfHostedInvalidPasswordError extends Schema.TaggedError<SelfHostedInvalidPasswordError>()(
	"@maple/http/errors/SelfHostedInvalidPasswordError",
	{
		message: Schema.String,
	},
	{ httpApiStatus: 401 },
) {}

/** Too many root-password attempts from one client; `retryAfterSeconds` is also sent as Retry-After. */
export class SelfHostedLoginRateLimitError extends Schema.TaggedError<SelfHostedLoginRateLimitError>()(
	"@maple/http/errors/SelfHostedLoginRateLimitError",
	{
		message: Schema.String,
		retryAfterSeconds: Schema.Number,
	},
	{ httpApiStatus: 429 },
) {}

export class PreviewSignInStatusResponse extends Schema.Class<PreviewSignInStatusResponse>(
	"PreviewSignInStatusResponse",
)({
	enabled: Schema.Boolean,
}) {}

export class PreviewSignInRequest extends Schema.Class<PreviewSignInRequest>("PreviewSignInRequest")({
	key: Schema.String,
}) {}

/** A single-use Clerk sign-in ticket; `<SignIn>` redeems it from `?__clerk_ticket=`. */
export class PreviewSignInResponse extends Schema.Class<PreviewSignInResponse>("PreviewSignInResponse")({
	ticket: Schema.String,
}) {}

export class PreviewSignInDisabledError extends Schema.TaggedError<PreviewSignInDisabledError>()(
	"@maple/http/errors/PreviewSignInDisabledError",
	{ message: Schema.String },
	{ httpApiStatus: 404 },
) {}

export class PreviewSignInInvalidKeyError extends Schema.TaggedError<PreviewSignInInvalidKeyError>()(
	"@maple/http/errors/PreviewSignInInvalidKeyError",
	{ message: Schema.String },
	{ httpApiStatus: 401 },
) {}

export class PreviewSignInUnavailableError extends Schema.TaggedError<PreviewSignInUnavailableError>()(
	"@maple/http/errors/PreviewSignInUnavailableError",
	{ message: Schema.String, cause: Schema.Defect() },
	{ httpApiStatus: 503 },
) {}

/** The products besides Maple, public fields only: the sign-in page brands and returns to them. */
export class PublicProductsResponse extends Schema.Class<PublicProductsResponse>("PublicProductsResponse")({
	products: Schema.Array(PublicProduct),
}) {}

export class AuthPublicApiGroup extends HttpApiGroup.make("authPublic")
	.add(
		HttpApiEndpoint.post("login", "/login", {
			payload: SelfHostedLoginRequest,
			success: SelfHostedLoginResponse,
			error: [
				SelfHostedAuthDisabledError,
				SelfHostedInvalidPasswordError,
				SelfHostedLoginRateLimitError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.post("cliDeviceStart", "/cli/device", {
			payload: CliDeviceStartRequest,
			success: CliDeviceStartResponse,
			error: [CliDevicePersistenceError, CliDeviceRateLimitError],
		}),
	)
	.add(
		HttpApiEndpoint.post("cliDevicePoll", "/cli/device/token", {
			payload: CliDevicePollRequest,
			success: CliDevicePollResponse,
			error: [CliDevicePersistenceError, CliDeviceRateLimitError],
		}),
	)
	// PR previews only: a shared access key buys a sign-in ticket for the preview reviewer.
	.add(
		HttpApiEndpoint.get("previewSignInStatus", "/preview/sign-in", {
			success: PreviewSignInStatusResponse,
		}),
	)
	.add(
		HttpApiEndpoint.post("previewSignIn", "/preview/sign-in", {
			payload: PreviewSignInRequest,
			success: PreviewSignInResponse,
			error: [
				PreviewSignInDisabledError,
				PreviewSignInInvalidKeyError,
				PreviewSignInUnavailableError,
				SelfHostedLoginRateLimitError,
			],
		}),
	)
	// Unauthenticated and cacheable: the sign-in page reads it before there is a session.
	.add(
		HttpApiEndpoint.get("listProducts", "/products", {
			success: PublicProductsResponse,
		}),
	)
	.prefix("/api/auth") {}

export class AuthApiGroup extends HttpApiGroup.make("auth")
	.add(
		HttpApiEndpoint.get("session", "/session", {
			success: SessionTenantResponse,
		}).annotate(EndpointAccess, "personal"),
	)
	// Renewal for self-hosted sessions, whose tokens are deliberately short-lived.
	// It sits in the authenticated group because the presented token IS the
	// credential: an expired one is rejected by the middleware and the operator
	// re-enters the root password, which is the intended end of a session.
	// Clerk-mode deployments get `SelfHostedAuthDisabledError` — Clerk renews its
	// own sessions.
	.add(
		HttpApiEndpoint.post("sessionRefresh", "/session/refresh", {
			success: SelfHostedLoginResponse,
			error: [SelfHostedAuthDisabledError, UnauthorizedError],
		}).annotate(EndpointAccess, "personal"),
	)
	.add(
		HttpApiEndpoint.delete("cliSessionRevoke", "/cli/session", {
			success: CliDeviceActionResponse,
			error: [CliDeviceConflictError, CliDevicePersistenceError],
		}).annotate(EndpointAccess, "personal"),
	)
	.prefix("/api/auth")
	.middleware(Authorization) {}

/**
 * Login approvals: each approve mints a credential for the signed-in user, so
 * these accept only a human session, never an API key (`SessionAuthorization`).
 */
// A pending login's user code approves a CLI session. As a `Redacted` param, server spans,
// request logs and client errors record it as `REDACTED` with no `RedactedNames` entry.
const CliUserCodeParams = { userCode: Schema.Redacted(Schema.String) }

export class AuthSessionApiGroup extends HttpApiGroup.make("authSession")
	.add(
		HttpApiEndpoint.get("cliDeviceInspect", "/cli/device/:userCode", {
			params: CliUserCodeParams,
			success: CliDeviceInfoResponse,
			error: [CliDeviceNotFoundError, CliDeviceExpiredError, CliDevicePersistenceError],
		}).annotate(EndpointAccess, "personal"),
	)
	.add(
		HttpApiEndpoint.post("cliDeviceApprove", "/cli/device/:userCode/approve", {
			params: CliUserCodeParams,
			success: CliDeviceActionResponse,
			error: [
				CliDeviceNotFoundError,
				CliDeviceExpiredError,
				CliDeviceConflictError,
				CliDevicePersistenceError,
			],
		}).annotate(EndpointAccess, requires("devices:connect")),
	)
	.add(
		HttpApiEndpoint.post("cliDeviceDeny", "/cli/device/:userCode/deny", {
			params: CliUserCodeParams,
			success: CliDeviceActionResponse,
			error: [
				CliDeviceNotFoundError,
				CliDeviceExpiredError,
				CliDeviceConflictError,
				CliDevicePersistenceError,
			],
		}).annotate(EndpointAccess, "personal"),
	)
	.add(
		HttpApiEndpoint.get("mcpOAuthAuthorizationInspect", "/mcp/oauth/authorization/:requestId", {
			params: { requestId: Schema.String },
			success: McpOAuthAuthorizationInfoResponse,
			error: [
				McpOAuthAuthorizationNotFoundError,
				McpOAuthAuthorizationExpiredError,
				McpOAuthPersistenceError,
			],
		}).annotate(EndpointAccess, "personal"),
	)
	.add(
		HttpApiEndpoint.post("mcpOAuthAuthorizationApprove", "/mcp/oauth/authorization/:requestId/approve", {
			params: { requestId: Schema.String },
			success: McpOAuthAuthorizationActionResponse,
			error: [
				McpOAuthAuthorizationNotFoundError,
				McpOAuthAuthorizationExpiredError,
				McpOAuthAuthorizationConflictError,
				McpOAuthPersistenceError,
			],
		}).annotate(EndpointAccess, requires("devices:connect")),
	)
	.add(
		HttpApiEndpoint.post("mcpOAuthAuthorizationDeny", "/mcp/oauth/authorization/:requestId/deny", {
			params: { requestId: Schema.String },
			success: McpOAuthAuthorizationActionResponse,
			error: [
				McpOAuthAuthorizationNotFoundError,
				McpOAuthAuthorizationExpiredError,
				McpOAuthAuthorizationConflictError,
				McpOAuthPersistenceError,
			],
		}).annotate(EndpointAccess, "personal"),
	)
	.prefix("/api/auth")
	.middleware(SessionAuthorization) {}
