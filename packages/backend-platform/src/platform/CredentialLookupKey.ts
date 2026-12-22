import { Config, Context, Effect, Layer, Redacted, type Result } from "effect"
import { ingestKeyLookupHmacKeyFrom } from "./credential-tokens"

export interface CredentialLookupKeyApi {
	readonly MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: Redacted.Redacted
	/** The same key, trimmed; read through `ingestKeyLookupHmacKey`. */
	readonly ingestKeyLookupHmacKey: Result.Result<string, string>
}

/**
 * The HMAC key API keys, ingest keys and connector credentials are looked up by, and unsubscribe
 * links are signed with, for a Worker that resolves or mints them.
 */
export class CredentialLookupKey extends Context.Service<CredentialLookupKey, CredentialLookupKeyApi>()(
	"@maple/backend/lib/CredentialLookupKey",
) {
	static readonly layer = Layer.effect(
		this,
		Effect.gen(function* () {
			const key = yield* Config.Redacted("MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY")
			return {
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: key,
				ingestKeyLookupHmacKey: ingestKeyLookupHmacKeyFrom(Redacted.value(key)),
			}
		}),
	)
}
