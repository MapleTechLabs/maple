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

describe("encodePublicId / decodePublicId", () => {
	it("round-trips a UUID internal ID", () => {
		const publicId = encodePublicId("key", UUID)
		expect(Str.startsWith("key_")(publicId)).toBe(true)
		expect(decodePublicId("key", publicId)).toBe(UUID)
	})

	it("round-trips a free-form string internal ID", () => {
		const internal = "my-dashboard-2024"
		const publicId = encodePublicId("dash", internal)
		expect(Str.startsWith("dash_")(publicId)).toBe(true)
		expect(decodePublicId("dash", publicId)).toBe(internal)
	})

	it("round-trips unicode free-form IDs", () => {
		const internal = "ダッシュ boards/π"
		expect(decodePublicId("dash", encodePublicId("dash", internal))).toBe(internal)
	})

	it("normalizes UUID case on round-trip", () => {
		expect(decodePublicId("key", encodePublicId("key", Str.toUpperCase(UUID)))).toBe(UUID)
	})

	it("rejects a wrong prefix", () => {
		const publicId = encodePublicId("key", UUID)
		expect(decodePublicId("dash", publicId)).toBeNull()
	})

	it("rejects garbage bodies", () => {
		expect(decodePublicId("key", "key_")).toBeNull()
		expect(decodePublicId("key", "key_0OIl")).toBeNull() // chars outside base58 alphabet
		expect(decodePublicId("key", "key_zzzz")).toBeNull() // undecodable payload
		expect(decodePublicId("key", "not-a-public-id")).toBeNull()
	})

	it("rejects oversized base58 bodies before decoding", () => {
		const oversizedRaw = `key_${Str.repeat(MAX_PUBLIC_ID_BODY_LENGTH + 1)("2")}`
		expect(decodePublicId("key", oversizedRaw)).toBeNull()

		const oversizedEncoded = encodePublicId("log", Str.repeat(MAX_PUBLIC_ID_BODY_LENGTH)("a"))
		expect(decodePublicId("log", oversizedEncoded)).toBeNull()

		// Legitimate free-form composite IDs and long session replay IDs round-trip.
		const composite = JSON.stringify(["2026-07-15 12:00:00.123", "00112233445566778899AABBCCDDEEFF"])
		expect(decodePublicId("log", encodePublicId("log", composite))).toBe(composite)

		const longSessionId = Str.repeat(200)("s")
		expect(decodePublicId("srep", encodePublicId("srep", longSessionId))).toBe(longSessionId)
	})
})

describe("PublicId schema codec", () => {
	const KeyId = PublicId(PublicIdPrefixes.apiKey, ApiKeyId)
	const decode = Schema.decodeUnknownSync(KeyId)
	const encode = Schema.encodeSync(KeyId)

	it("decodes a wire public ID to the internal branded ID", () => {
		const wire = encodePublicId("key", UUID)
		expect(decode(wire)).toBe(UUID)
	})

	it("encodes an internal ID to the wire public ID", () => {
		const internal = Schema.decodeSync(ApiKeyId)(UUID)
		expect(encode(internal)).toBe(encodePublicId("key", UUID))
	})

	it("decodes a raw UUID to the same internal ID as its public ID", () => {
		expect(decode(Str.toUpperCase(UUID))).toBe(decode(encodePublicId("key", UUID)))
	})

	it("fails decode on a malformed wire ID", () => {
		expect(() => decode("key_not!base58")).toThrow()
		expect(() => decode("dash_abc")).toThrow()
		expect(() => decode(`key_${Str.repeat(MAX_PUBLIC_ID_BODY_LENGTH + 1)("2")}`)).toThrow()
	})
})
