import { optionalRedacted, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

export const awsOidcConfig = Config.all({
	/**
	 * Maple's AWS OIDC signing key (PKCS#8 PEM, RSA). Customer roles trust the tokens it signs for
	 * the `{MAPLE_API_BASE_URL}/oidc/aws` issuer. Unset: AWS cannot be connected.
	 */
	MAPLE_AWS_OIDC_SIGNING_KEY: optionalRedacted("MAPLE_AWS_OIDC_SIGNING_KEY"),
	MAPLE_API_BASE_URL: stringWithDefault("MAPLE_API_BASE_URL", "http://127.0.0.1:3472"),
})

export const readAwsOidcConfig = readOptionalConfig(awsOidcConfig)
