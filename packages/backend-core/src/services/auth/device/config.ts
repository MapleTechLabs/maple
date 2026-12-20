import { optionalRedacted, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

export const deviceAuthConfig = Config.all({
	/** Signs device access tokens and App Attest challenges (PKCS#8 PEM, EC P-256). */
	MAPLE_DEVICE_TOKEN_SIGNING_KEY: optionalRedacted("MAPLE_DEVICE_TOKEN_SIGNING_KEY"),
	/** The iOS app's bundle id; with `APNS_TEAM_ID` it is the App ID App Attest attests to. */
	MAPLE_IOS_BUNDLE_ID: stringWithDefault("MAPLE_IOS_BUNDLE_ID", "com.maple.mobile"),
	/** Accept App Attest's `appattestdevelop` environment (Xcode builds). Never in production. */
	MAPLE_APP_ATTEST_ALLOW_DEVELOPMENT: stringWithDefault("MAPLE_APP_ATTEST_ALLOW_DEVELOPMENT", "false").pipe(
		Config.map((value) => value === "true"),
	),
})

export const readDeviceAuthConfig = readOptionalConfig(deviceAuthConfig)
