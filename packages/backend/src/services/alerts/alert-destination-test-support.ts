import { AlertValidationError } from "@maple/domain/http"
import { Effect, Option, Schema } from "effect"
import { parseSecretKeyring, sealSecret } from "@maple/backend/platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend/platform/secret-slots"
import type { DeliverableDestination } from "./AlertDestinationDelivery"

export const destinationTestKey = Buffer.alloc(32, 7).toString("base64")
const encodeSecret = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const sealError = (message: string) => new AlertValidationError({ message, details: [] })

/** Accept malformed payloads too, so hydration tests can exercise invalid stored data. */
export const sealTestDestination = (
	row: Pick<DeliverableDestination, "id" | "orgId" | "name" | "type" | "configJson">,
	secret: unknown,
) =>
	Effect.gen(function* () {
		const keyring = yield* parseSecretKeyring(
			{ primary: destinationTestKey, decryptOnly: Option.none() },
			sealError,
		)
		const plaintext = yield* encodeSecret(secret)
		const sealed = yield* sealSecret(
			keyring,
			alertDestinationSecretSlot,
			{ orgId: row.orgId, id: row.id },
			plaintext,
			sealError,
		)
		return { ...row, secretCiphertext: sealed.ciphertext, secretIv: sealed.iv, secretTag: sealed.tag }
	})
