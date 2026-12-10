import { describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Context, Effect, Exit, Layer } from "effect"
import { Env } from "./Env"

const buildEnv = (overrides: Record<string, string>) =>
	Layer.build(
		Env.layer.pipe(
			Layer.provide(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						TINYBIRD_HOST: "https://api.tinybird.co",
						TINYBIRD_TOKEN: "test-token",
						MAPLE_DEFAULT_ORG_ID: "default",
						MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
						MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
						...overrides,
					}),
				),
			),
		),
	).pipe(Effect.scoped)

const ROOT_PASSWORD = "q3V9n0bS1xYp4LmK8rT2wZcA"

const CLERK_DEPS = {
	CLERK_SECRET_KEY: "sk_test_123",
	TINYBIRD_SIGNING_KEY: "tb_signing_key",
	TINYBIRD_WORKSPACE_ID: "ws_123",
}

describe("Env MAPLE_AUTH_MODE validation", () => {
	it.effect("defaults unset and blank MAPLE_AUTH_MODE to self_hosted", () =>
		Effect.gen(function* () {
			const unset = yield* buildEnv({ MAPLE_ROOT_PASSWORD: ROOT_PASSWORD })
			expect(Context.get(unset, Env).MAPLE_AUTH_MODE).toBe("self_hosted")

			const blank = yield* buildEnv({ MAPLE_AUTH_MODE: "   ", MAPLE_ROOT_PASSWORD: ROOT_PASSWORD })
			expect(Context.get(blank, Env).MAPLE_AUTH_MODE).toBe("self_hosted")
		}),
	)

	it.effect("trims and normalises known auth modes at boot", () =>
		Effect.gen(function* () {
			const clerk = yield* buildEnv({ MAPLE_AUTH_MODE: "  CLERK  ", ...CLERK_DEPS })
			expect(Context.get(clerk, Env).MAPLE_AUTH_MODE).toBe("clerk")

			const selfHosted = yield* buildEnv({
				MAPLE_AUTH_MODE: " SELF_HOSTED ",
				MAPLE_ROOT_PASSWORD: ROOT_PASSWORD,
			})
			expect(Context.get(selfHosted, Env).MAPLE_AUTH_MODE).toBe("self_hosted")
		}),
	)

	it.effect("refuses to boot on an unknown non-empty MAPLE_AUTH_MODE", () =>
		Effect.gen(function* () {
			const typo = yield* Effect.flip(
				buildEnv({ MAPLE_AUTH_MODE: "clrek", MAPLE_ROOT_PASSWORD: ROOT_PASSWORD, ...CLERK_DEPS }),
			)
			expect(typo.message).toContain("MAPLE_AUTH_MODE")
			expect(typo.message).toContain("clrek")

			const hyphenated = yield* Effect.exit(
				buildEnv({ MAPLE_AUTH_MODE: "self-hosted", MAPLE_ROOT_PASSWORD: ROOT_PASSWORD }),
			)
			expect(Exit.isFailure(hyphenated)).toBe(true)
		}),
	)
})
