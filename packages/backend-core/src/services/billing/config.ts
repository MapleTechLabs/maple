import { optionalRedacted, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"
import { DEFAULT_AUTUMN_API_URL } from "./autumn-api"

export const billingConfig = Config.all({
	AUTUMN_SECRET_KEY: optionalRedacted("AUTUMN_SECRET_KEY"),
	AUTUMN_API_URL: stringWithDefault("AUTUMN_API_URL", DEFAULT_AUTUMN_API_URL),
	STRIPE_API_URL: stringWithDefault("STRIPE_API_URL", "https://api.stripe.com"),
})

export const readBillingConfig = readOptionalConfig(billingConfig)
