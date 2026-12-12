import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import { IsoDateTimeString, UserId } from "@maple/primitives"
import { ModelCredential, ModelProvider, ModelProtocol } from "../model-provider"
import { SessionAuthorization } from "./current-tenant"
import { EndpointAccess, handlerChecks } from "./endpoint-access"
import { HttpTaggedError } from "./error-policy"

export const MODEL_BASE_URL_MAX_LENGTH = 2048
export const MODEL_API_KEY_MAX_LENGTH = 512
export const MODEL_ID_MAX_LENGTH = 256

/**
 * The org's model provider, as the settings page sees it. No credential ever comes back: `keyHint`
 * is a stored key's last four characters, and a federated credential has none at all.
 *
 * `oidcIssuer` and `oidcAudience` are what the org's endpoint is configured to trust, so the page can
 * hand out a copy-paste pair instead of asking the user to derive them.
 */
export class ModelProviderDocument extends Schema.Class<ModelProviderDocument>("ModelProviderDocument")({
	provider: ModelProvider,
	/** The shape in use, which is the provider's own unless it is `custom`. */
	protocol: ModelProtocol,
	/** Null where the provider's own endpoint is used. */
	baseUrl: Schema.NullOr(Schema.String),
	/** Null where the provider's default model is used. */
	model: Schema.NullOr(Schema.String),
	/** Maple's own account: nothing is stored, and this is what an empty row reads as. */
	usesMapleAccount: Schema.Boolean,
	credential: ModelCredential,
	/** The stored key's last four characters; null for a federated credential or no credential. */
	keyHint: Schema.NullOr(Schema.String),
	oidcIssuer: Schema.NullOr(Schema.String),
	oidcAudience: Schema.NullOr(Schema.String),
	updatedAt: Schema.NullOr(IsoDateTimeString),
	updatedBy: Schema.NullOr(UserId),
}) {}

/**
 * One save of the provider choice. `provider = "maple"` clears the row; every other provider needs
 * a credential, and `custom` also needs the endpoint and its shape.
 *
 * `apiKey` is required when the credential is `api_key` and ignored otherwise, so the page can keep
 * the field across a switch to workload identity without the server storing a stray secret.
 */
export class ModelProviderUpdateRequest extends Schema.Class<ModelProviderUpdateRequest>(
	"ModelProviderUpdateRequest",
)({
	provider: ModelProvider,
	protocol: Schema.optionalKey(ModelProtocol),
	baseUrl: Schema.optionalKey(Schema.String),
	model: Schema.optionalKey(Schema.String),
	credential: Schema.optionalKey(ModelCredential),
	apiKey: Schema.optionalKey(Schema.String),
}) {}

/** The database could not be reached; its own text can carry internals, so it stays server-side. */
export class ModelProviderPersistenceError extends HttpTaggedError<ModelProviderPersistenceError>()(
	"@maple/http/model-provider/ModelProviderPersistenceError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.String) },
	{
		status: 503,
		code: "model_provider_unavailable",
		title: "Model provider settings are temporarily unavailable",
		message: "The setting could not be read or saved right now. Try again in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

export class ModelProviderForbiddenError extends HttpTaggedError<ModelProviderForbiddenError>()(
	"@maple/http/model-provider/ModelProviderForbiddenError",
	{ message: Schema.String },
	{
		status: 403,
		code: "model_provider_forbidden",
		title: "Permission required",
		retry: "never",
		recovery: "request_access",
		exposure: "public_message",
	},
) {}

/** The choice is not one a deployment can carry out. The message says which part, and why. */
export class ModelProviderValidationError extends HttpTaggedError<ModelProviderValidationError>()(
	"@maple/http/model-provider/ModelProviderValidationError",
	{ message: Schema.String },
	{
		status: 400,
		code: "model_provider_invalid",
		title: "Model provider not accepted",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** This deployment cannot federate: it has no signing key, so `workload_identity` cannot be saved. */
export class ModelProviderFederationUnavailableError extends HttpTaggedError<ModelProviderFederationUnavailableError>()(
	"@maple/http/model-provider/ModelProviderFederationUnavailableError",
	{ message: Schema.String },
	{
		status: 409,
		code: "model_provider_federation_unavailable",
		title: "Workload identity is not configured",
		retry: "never",
		recovery: "contact_support",
		exposure: "public_message",
	},
) {}

export class ModelProviderApiGroup extends HttpApiGroup.make("modelProvider")
	.add(
		HttpApiEndpoint.get("get", "/", {
			success: ModelProviderDocument,
			error: ModelProviderPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.put("set", "/", {
			payload: ModelProviderUpdateRequest,
			success: ModelProviderDocument,
			error: [
				ModelProviderPersistenceError,
				ModelProviderForbiddenError,
				ModelProviderValidationError,
				ModelProviderFederationUnavailableError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.delete("remove", "/", {
			success: ModelProviderDocument,
			error: [ModelProviderPersistenceError, ModelProviderForbiddenError],
		}),
	)
	.prefix("/internal/model-provider")
	// The handler checks `llm_keys:manage` itself; without a mark the edge refuses every write as an
	// unmarked endpoint, which reads as "your role doesn't allow this" no matter the role.
	.annotate(EndpointAccess, handlerChecks("llm_keys:manage"))
	.middleware(SessionAuthorization) {}
