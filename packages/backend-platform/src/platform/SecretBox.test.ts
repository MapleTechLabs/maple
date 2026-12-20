import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, String as Str } from "effect"
import { hkdfSha256, openSecret, parseSecretKeyring, sealSecret, type SecretSlot } from "./SecretBox"

const keyOf = (byte: number) => Buffer.alloc(32, byte).toString("base64")

const keyring = (primary: number, ...decryptOnly: ReadonlyArray<number>) =>
	parseSecretKeyring(
		{
			primary: keyOf(primary),
			decryptOnly:
				decryptOnly.length === 0
					? Option.none()
					: Option.some(Arr.join(Arr.map(decryptOnly, keyOf), ",")),
		},
		(message) => message,
	)

interface Ref {
	readonly orgId: string
	readonly id: string
}

const slot: SecretSlot<Ref> = {
	name: "widgets.secret",
	binding: (ref) => [ref.orgId, ref.id],
}

const otherSlot: SecretSlot<Ref> = {
	name: "widgets.other_secret",
	binding: (ref) => [ref.orgId, ref.id],
}

const ref: Ref = { orgId: "org_a", id: "row_1" }
const fail = (message: string) => message

describe("hkdfSha256", () => {
	it("matches RFC 5869 test case 3 (empty salt and info)", () => {
		const inputKey = Buffer.alloc(22, 0x0b)
		expect(hkdfSha256(inputKey, "").toString("hex")).toBe(
			"8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d",
		)
	})
})

it.effect("parseSecretKeyring", () =>
	Effect.gen(function* () {
		// names the setting when the primary key is missing or malformed
		const missing = yield* parseSecretKeyring({ primary: "  ", decryptOnly: Option.none() }, fail).pipe(
			Effect.flip,
		)
		const short = yield* parseSecretKeyring(
			{ primary: Buffer.alloc(16, 1).toString("base64"), decryptOnly: Option.none() },
			fail,
		).pipe(Effect.flip)
		expect(missing).toBe("MAPLE_INGEST_KEY_ENCRYPTION_KEY is required")
		expect(short).toBe("MAPLE_INGEST_KEY_ENCRYPTION_KEY must be base64 for exactly 32 bytes")

		// rejects a malformed decrypt-only key instead of dropping it
		const error = yield* parseSecretKeyring(
			{ primary: keyOf(1), decryptOnly: Option.some(`${keyOf(2)},not-a-key`) },
			fail,
		).pipe(Effect.flip)
		expect(error).toContain("MAPLE_INGEST_KEY_DECRYPTION_KEYS")

		// lists the primary once when it is repeated in the decrypt-only list
		const ring = yield* parseSecretKeyring(
			{ primary: keyOf(1), decryptOnly: Option.some(`${keyOf(1)}, ${keyOf(2)} ,${keyOf(2)}`) },
			fail,
		)
		expect(Arr.map(ring.keys, (key) => key.id)).toEqual([ring.primary.id, (yield* keyring(2)).primary.id])
	}),
)

it.effect("v2 envelope", () =>
	Effect.gen(function* () {
		{
			// round-trips and records the sealing key's id in the ciphertext
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(ring, slot, ref, "hunter2", fail)
			expect(Str.startsWith(`v2.${ring.primary.id}.`)(sealed.ciphertext)).toBe(true)
			expect(yield* openSecret(ring, slot, ref, sealed, fail)).toBe("hunter2")
		}
		{
			// does not open on another row, another org or another column
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(ring, slot, ref, "hunter2", fail)
			const outcomes = yield* Effect.all([
				openSecret(ring, slot, { ...ref, id: "row_2" }, sealed, fail).pipe(Effect.option),
				openSecret(ring, slot, { ...ref, orgId: "org_b" }, sealed, fail).pipe(Effect.option),
				openSecret(ring, otherSlot, ref, sealed, fail).pipe(Effect.option),
			])
			expect(outcomes).toEqual([Option.none(), Option.none(), Option.none()])
		}
		{
			// keeps (org, row) boundaries apart when ids contain the separator
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(ring, slot, { orgId: "a", id: "b,1:c" }, "x", fail)
			const moved = yield* openSecret(ring, slot, { orgId: "a,1:b", id: "c" }, sealed, fail).pipe(
				Effect.option,
			)
			expect(moved).toEqual(Option.none())
		}
		{
			// refuses a tag cut down to fewer bytes
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(ring, slot, ref, "hunter2", fail)
			const shortTag = Buffer.from(sealed.tag, "base64").subarray(0, 4).toString("base64")
			const outcome = yield* openSecret(ring, slot, ref, { ...sealed, tag: shortTag }, fail).pipe(
				Effect.flip,
			)
			expect(outcome).toBe("Decryption failed")
		}
		{
			// opens with a decrypt-only key after the primary is rotated
			const sealed = yield* sealSecret(yield* keyring(1), slot, ref, "hunter2", fail)
			expect(yield* openSecret(yield* keyring(2, 1), slot, ref, sealed, fail)).toBe("hunter2")
		}
		{
			// says so when the sealing key is not held
			const sealed = yield* sealSecret(yield* keyring(1), slot, ref, "hunter2", fail)
			const error = yield* openSecret(yield* keyring(2), slot, ref, sealed, fail).pipe(Effect.flip)
			expect(error).toBe("Sealed with a key this deployment does not hold")
		}
	}),
)

interface DestinationRef extends Ref {
	readonly url: string
}

const destinationSlot: SecretSlot<DestinationRef> = {
	name: "widgets.secret",
	binding: (ref) => [ref.orgId, ref.id],
	destination: (ref) => [ref.url],
}

const relabel = (stored: { readonly ciphertext: string }, version: string) => ({
	...stored,
	ciphertext: Str.replace(/^v2\./, `${version}.`)(stored.ciphertext),
})

it.effect("v3 envelope", () =>
	Effect.gen(function* () {
		{
			// seals a slot with a destination in v3, which opens only for that destination
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(
				ring,
				destinationSlot,
				{ ...ref, url: "https://a" },
				"hunter2",
				fail,
			)
			expect(Str.startsWith(`v3.${ring.primary.id}.`)(sealed.ciphertext)).toBe(true)
			expect(yield* openSecret(ring, destinationSlot, { ...ref, url: "https://a" }, sealed, fail)).toBe(
				"hunter2",
			)
			const moved = yield* openSecret(
				ring,
				destinationSlot,
				{ ...ref, url: "https://attacker" },
				sealed,
				fail,
			).pipe(Effect.flip)
			expect(moved).toBe("Decryption failed")
		}
		{
			// refuses a v2 value on a slot that has a destination: it is not bound to one
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(ring, slot, ref, "hunter2", fail)
			const error = yield* openSecret(
				ring,
				destinationSlot,
				{ ...ref, url: "https://a" },
				sealed,
				fail,
			).pipe(Effect.flip)
			expect(error).toBe("Stored value is not bound to its destination")
		}
		{
			// does not open a v2 value relabelled v3: the destination is not in its AAD
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(ring, slot, ref, "hunter2", fail)
			const error = yield* openSecret(
				ring,
				destinationSlot,
				{ ...ref, url: "https://a" },
				{ ...sealed, ...relabel(sealed, "v3") },
				fail,
			).pipe(Effect.flip)
			expect(error).toBe("Decryption failed")
		}
		{
			// does not open a v2 value relabelled v3 even when the destination is empty
			const ring = yield* keyring(1)
			const noDestination: SecretSlot<Ref> = { ...slot, destination: () => [] }
			const sealed = yield* sealSecret(ring, slot, ref, "hunter2", fail)
			const error = yield* openSecret(
				ring,
				noDestination,
				ref,
				{ ...sealed, ...relabel(sealed, "v3") },
				fail,
			).pipe(Effect.flip)
			expect(error).toBe("Decryption failed")
		}
		{
			// is refused on a slot that names no destination
			const ring = yield* keyring(1)
			const sealed = yield* sealSecret(ring, slot, ref, "hunter2", fail)
			const error = yield* openSecret(
				ring,
				slot,
				ref,
				{ ...sealed, ...relabel(sealed, "v3") },
				fail,
			).pipe(Effect.flip)
			expect(error).toBe("Stored value names a destination this slot has not")
		}
	}),
)

describe("pre-v2 envelope", () => {
	it.effect("is refused, so an unbound value cannot be replayed onto a row", () =>
		Effect.gen(function* () {
			const ring = yield* keyring(1)
			const old = {
				ciphertext: Buffer.from("old-ciphertext").toString("base64"),
				iv: Buffer.alloc(12, 1).toString("base64"),
				tag: Buffer.alloc(16, 1).toString("base64"),
			}
			const error = yield* openSecret(ring, slot, ref, old, fail).pipe(Effect.flip)
			expect(error).toBe("Stored value is not in the v2 or v3 envelope")
		}),
	)
})
