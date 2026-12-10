import { String as Str } from "effect"

/**
 * The audience every model-endpoint token carries.
 *
 * One fixed value, never the endpoint's URL: a gateway (or a provider that trusts Maple) is
 * configured with it once, and moving the gateway does not invalidate every org's config.
 */
export const MODEL_OIDC_AUDIENCE = "maple-models"

/**
 * The issuer a model endpoint trusts: `{api}/oidc/models`.
 *
 * A second issuer path on the same signing key and JWKS as `{api}/oidc/aws`, so a deployment that
 * already signs AWS tokens needs no new secret to federate model credentials.
 */
export const modelOidcIssuer = (apiBaseUrl: string) => {
	// A scan, not a `/\/+$/` regex: that one backtracks on a long run of slashes.
	let end = apiBaseUrl.length
	while (end > 0 && apiBaseUrl[end - 1] === "/") end--
	return `${Str.slice(0, end)(apiBaseUrl)}/oidc/models`
}
