import { expect, it } from "@effect/vitest"
import { ConfigProvider, Context, Effect, Exit, Layer } from "effect"
import { Env } from "./Env"

const buildEnv = (overrides: Record<string, string>) =>
	Layer.build(
		Env.layer.pipe(
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						MAPLE_DEFAULT_ORG_ID: "default",
						MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
						...overrides,
					}),
				),
			),
		),
	).pipe(Effect.scoped)

const CLERK_DEPS = { CLERK_SECRET_KEY: "sk_test_123" }

it.effect("Env MAPLE_AUTH_MODE validation", () =>
	Effect.gen(function* () {
		// defaults unset and blank MAPLE_AUTH_MODE to self_hosted
		const unset = yield* buildEnv({})
		expect(Context.get(unset, Env).MAPLE_AUTH_MODE).toBe("self_hosted")

		const blank = yield* buildEnv({ MAPLE_AUTH_MODE: "   " })
		expect(Context.get(blank, Env).MAPLE_AUTH_MODE).toBe("self_hosted")

		// trims and normalises known auth modes at boot
		const clerk = yield* buildEnv({ MAPLE_AUTH_MODE: "  CLERK  ", ...CLERK_DEPS })
		expect(Context.get(clerk, Env).MAPLE_AUTH_MODE).toBe("clerk")

		const selfHosted = yield* buildEnv({
			MAPLE_AUTH_MODE: " SELF_HOSTED ",
		})
		expect(Context.get(selfHosted, Env).MAPLE_AUTH_MODE).toBe("self_hosted")

		// refuses to boot on an unknown non-empty MAPLE_AUTH_MODE
		const typo = yield* Effect.flip(buildEnv({ MAPLE_AUTH_MODE: "clrek", ...CLERK_DEPS }))
		expect(typo.message).toContain("MAPLE_AUTH_MODE")
		expect(typo.message).toContain("clrek")

		// Clerk mode needs the directory's key in every Worker, session-serving or not
		const keyless = yield* Effect.flip(buildEnv({ MAPLE_AUTH_MODE: "clerk" }))
		expect(keyless.message).toContain("CLERK_SECRET_KEY is required")

		const hyphenated = yield* Effect.exit(buildEnv({ MAPLE_AUTH_MODE: "self-hosted" }))
		expect(Exit.isFailure(hyphenated)).toBe(true)
	}),
)
