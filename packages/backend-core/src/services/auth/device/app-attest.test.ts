import { expect, it } from "@effect/vitest"
import { Effect, Exit, Option, Array as Arr } from "effect"
import { makeSyntheticAttestation } from "@maple/backend-testing/app-attest-fixture"
import { type AppAttestInput, verifyAppAttestation } from "./app-attest"
import { sha256 } from "./jose"
import fixtures from "./fixtures/app-attest.json"

const REAL_APP_ID = "V8H6LQ9448.io.uebelacker.AppAttestExample"
// Inside both fixture leaves' validity windows (production leaf: 2024-02-06 to 2024-12-21).
const REAL_NOW = Date.UTC(2024, 5, 1)
const SYNTHETIC_APP_ID = "TEAMID1234.com.maple.mobile"
const NOW = Date.UTC(2026, 9, 24)

const realInput = (fixture: { attestation: string; keyId: string; challenge: string }): AppAttestInput => ({
	attestationObject: new Uint8Array(Buffer.from(fixture.attestation, "base64")),
	keyId: new Uint8Array(Buffer.from(fixture.keyId, "base64")),
	clientDataHash: sha256(new Uint8Array(Buffer.from(fixture.challenge, "base64"))),
	appId: REAL_APP_ID,
	allowDevelopment: false,
	nowMs: REAL_NOW,
})

const failureReason = async (input: AppAttestInput) => {
	const exit = await Effect.runPromiseExit(verifyAppAttestation(input))
	if (Exit.isSuccess(exit)) return "verified"
	const error = Option.getOrUndefined(Arr.findFirst(exit.cause.reasons, (reason) => reason._tag === "Fail"))
	return error?._tag === "Fail" ? error.error.reason : "defect"
}

const synthetic = async (overrides: Partial<Parameters<typeof makeSyntheticAttestation>[0]> = {}) => {
	const clientDataHash = sha256("challenge.jkt")
	const built = await makeSyntheticAttestation({ appId: SYNTHETIC_APP_ID, clientDataHash, ...overrides })
	return {
		attestationObject: built.attestationObject,
		keyId: built.keyId,
		clientDataHash,
		appId: SYNTHETIC_APP_ID,
		allowDevelopment: false,
		nowMs: NOW,
		rootCertificate: built.rootCertificate,
	} satisfies AppAttestInput
}

it("App Attest verification against Apple's chain", async () => {
	{
		// verifies a real production attestation
		const result = await Effect.runPromise(verifyAppAttestation(realInput(fixtures.production)))
		expect(result.environment).toBe("production")
		expect(result.counter).toBe(0)
		expect(result.receipt?.length).toBeGreaterThan(0)
	}
	{
		// accepts a development attestation only where allowed
		const input = realInput(fixtures.development)
		expect(await failureReason(input)).toBe("environment")
		const result = await Effect.runPromise(verifyAppAttestation({ ...input, allowDevelopment: true }))
		expect(result.environment).toBe("development")
	}

	// rejects a different challenge
	expect(
		await failureReason({
			...realInput(fixtures.production),
			clientDataHash: sha256("another challenge"),
		}),
	).toBe("nonce")

	// rejects another app's attestation
	expect(
		await failureReason({ ...realInput(fixtures.production), appId: "V8H6LQ9448.com.example.other" }),
	).toBe("app_id")

	// rejects a key id the leaf does not certify
	expect(await failureReason({ ...realInput(fixtures.production), keyId: sha256("some other key") })).toBe(
		"key_id",
	)

	// rejects the chain once the leaf has expired
	expect(await failureReason({ ...realInput(fixtures.production), nowMs: Date.UTC(2026, 0, 1) })).toBe(
		"chain",
	)

	{
		// rejects Apple's chain under a different trust anchor
		const other = await synthetic()
		expect(
			await failureReason({
				...realInput(fixtures.production),
				rootCertificate: other.rootCertificate,
			}),
		).toBe("chain")
	}
})

it("App Attest verification steps on generated chains", async () => {
	// verifies a well-formed attestation under its own root
	const result = await Effect.runPromise(verifyAppAttestation(await synthetic()))
	expect(result.environment).toBe("production")

	// rejects a chain that does not reach the trusted root
	const input = await synthetic()
	const stranger = await synthetic()
	expect(await failureReason({ ...input, rootCertificate: stranger.rootCertificate })).toBe("chain")

	// rejects a leaf committing to another nonce
	expect(await failureReason(await synthetic({ nonceOverride: sha256("not the nonce") }))).toBe("nonce")

	// rejects a non-zero counter
	expect(await failureReason(await synthetic({ counter: 1 }))).toBe("counter")

	// rejects a credential id other than the key id
	expect(await failureReason(await synthetic({ credentialIdOverride: sha256("other credential") }))).toBe(
		"credential_id",
	)

	// rejects bytes that are not an attestation object
	expect(
		await failureReason({ ...(await synthetic()), attestationObject: new Uint8Array([1, 2, 3]) }),
	).toBe("format")
})
