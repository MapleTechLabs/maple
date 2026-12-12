import { Schema } from "effect"

/**
 * Where an org's AI turns get their model. `maple` is the deployment's own account and the default:
 * a provider row is only written when the org brings its own.
 */
export const ModelProvider = Schema.Literals([
	"maple",
	"openrouter",
	"openai",
	"anthropic",
	"custom",
])
export type ModelProvider = typeof ModelProvider.Type

/**
 * The wire shape an endpoint speaks. Fixed providers have theirs; `custom` is where the org picks
 * one, so a gateway serving Claude's Messages API and one serving chat completions both fit.
 */
export const ModelProtocol = Schema.Literals(["openai", "anthropic"])
export type ModelProtocol = typeof ModelProtocol.Type

/** The shape each fixed provider speaks: only `custom` lets the org choose. */
export const modelProtocolFor = (provider: ModelProvider): ModelProtocol =>
	provider === "anthropic" ? "anthropic" : "openai"

/**
 * How the credential reaches the endpoint.
 *
 * `api_key` stores a sealed secret. `workload_identity` stores nothing: Maple mints a short-lived
 * OIDC token from `{api}/oidc/models` (see `@maple/domain/model-oidc`) and sends that, so the
 * endpoint trusts an issuer instead of holding a long-lived key.
 */
export const ModelCredential = Schema.Literals(["api_key", "workload_identity"])
export type ModelCredential = typeof ModelCredential.Type

/** A credential an endpoint cannot be reached without. `maple` needs none: the deployment has one. */
export const modelProviderNeedsCredential = (provider: ModelProvider): boolean => provider !== "maple"

/** Only `custom` carries an endpoint and a protocol of its own; the rest are well-known. */
export const modelProviderIsCustom = (provider: ModelProvider): boolean => provider === "custom"
