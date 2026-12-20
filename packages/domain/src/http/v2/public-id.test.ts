import { describe, expect, it } from "vitest"
import { Schema, String as Str } from "effect"
import { ApiKeyId } from "@maple/primitives"
import {
	decodePublicId,
	encodePublicId,
	MAX_PUBLIC_ID_BODY_LENGTH,
	PublicId,
	PublicIdPrefixes,
} from "./public-id"

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"

it("encodePublicId / decodePublicId", () => {
	{
		// round-trips a UUID internal ID
		const publicId = encodePublicId("key", UUID)
		expect.soft(Str.startsWith("key_")(publicId)).toBe(true)
		expect.soft(decodePublicId("key", publicId)).toBe(UUID)
	}
	{
		// round-trips a free-form string internal ID
		const internal = "my-dashboard-2024"
		const publicId = encodePublicId("dash", internal)
		expect.soft(Str.startsWith("dash_")(publicId)).toBe(true)
		expect.soft(decodePublicId("dash", publicId)).toBe(internal)
	}
	{
		// round-trips unicode free-form IDs
		const internal = "ダッシュ boards/π"
		expect.soft(decodePublicId("dash", encodePublicId("dash", internal))).toBe(internal)
	}

	// normalizes UUID case on round-trip
	expect.soft(decodePublicId("key", encodePublicId("key", Str.toUpperCase(UUID)))).toBe(UUID)

	{
		// rejects a wrong prefix
		const publicId = encodePublicId("key", UUID)
		expect.soft(decodePublicId("dash", publicId)).toBeNull()
	}

	// rejects garbage bodies
	expect.soft(decodePublicId("key", "key_")).toBeNull()
	expect.soft(decodePublicId("key", "key_0OIl")).toBeNull() // chars outside base58 alphabet
	expect.soft(decodePublicId("key", "key_zzzz")).toBeNull() // undecodable payload
	expect.soft(decodePublicId("key", "not-a-public-id")).toBeNull()

	{
		// rejects oversized base58 bodies before decoding
		const oversizedRaw = `key_${Str.repeat(MAX_PUBLIC_ID_BODY_LENGTH + 1)("2")}`
		expect.soft(decodePublicId("key", oversizedRaw)).toBeNull()

		const oversizedEncoded = encodePublicId("log", Str.repeat(MAX_PUBLIC_ID_BODY_LENGTH)("a"))
		expect.soft(decodePublicId("log", oversizedEncoded)).toBeNull()

		// Legitimate free-form composite IDs and long session replay IDs round-trip.
		const composite = JSON.stringify(["2026-07-15 12:00:00.123", "00112233445566778899AABBCCDDEEFF"])
		expect.soft(decodePublicId("log", encodePublicId("log", composite))).toBe(composite)

		const longSessionId = Str.repeat(200)("s")
		expect.soft(decodePublicId("srep", encodePublicId("srep", longSessionId))).toBe(longSessionId)
	}
})

describe("PublicId schema codec", () => {
	const KeyId = PublicId(PublicIdPrefixes.apiKey, ApiKeyId)
	const decode = Schema.decodeUnknownSync(KeyId)
	const encode = Schema.encodeSync(KeyId)

	it("decodes a wire public ID to the internal branded ID", () => {
		const wire = encodePublicId("key", UUID)
		expect.soft(decode(wire)).toBe(UUID)

		// encodes an internal ID to the wire public ID
		const internal = Schema.decodeSync(ApiKeyId)(UUID)
		expect.soft(encode(internal)).toBe(encodePublicId("key", UUID))

		// decodes a raw UUID to the same internal ID as its public ID
		expect.soft(decode(Str.toUpperCase(UUID))).toBe(decode(encodePublicId("key", UUID)))

		// fails decode on a malformed wire ID
		expect(() => decode("key_not!base58")).toThrow()
		expect(() => decode("dash_abc")).toThrow()
		expect(() => decode(`key_${Str.repeat(MAX_PUBLIC_ID_BODY_LENGTH + 1)("2")}`)).toThrow()
	})
})
