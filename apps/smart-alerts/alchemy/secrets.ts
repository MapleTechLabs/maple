/** The secrets the Maple AI Alerts worker stores in Secrets Manager, read from the deploy's environment. */
import * as Config from "effect/Config"
import * as Secrets from "@maple/infra/secrets"

export const smartAlertsSecrets = Config.all({
	otelIngestKey: Secrets.OtelIngestKey.requiredValue,
})
