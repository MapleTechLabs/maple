import { expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, Exit, Layer } from "effect"
import { Env } from "./Env"
import { SessionAuthConfig } from "./SessionAuthConfig"

const build = <A, E>(layer: Layer.Layer<A, E>, overrides: Record<string, string>) =>
	Layer.build(
		layer.pipe(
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

const buildSession = (overrides: Record<string, string>) => build(SessionAuthConfig.layer, overrides)

it.effect("requires the credential its auth mode verifies sessions with", () =>
	Effect.gen(function* () {
		const selfHosted = yield* Effect.flip(buildSession({}))
		expect(selfHosted.message).toContain("MAPLE_ROOT_PASSWORD is required")

		const clerk = yield* Effect.flip(buildSession({ MAPLE_AUTH_MODE: "clerk" }))
		expect(clerk.message).toContain("CLERK_SECRET_KEY is required")

		// A Worker that serves no sessions needs no root password.
		const exit = yield* Effect.exit(build(Env.layer, {}))
		expect(Exit.isSuccess(exit)).toBe(true)
	}),
)

it.effect("root password policy", () =>
	Effect.gen(function* () {
		// refuses to start self-hosted with a placeholder or short root password
		const placeholder = yield* Effect.flip(
			buildSession({ MAPLE_AUTH_MODE: "self_hosted", MAPLE_ROOT_PASSWORD: "change-me" }),
		)
		expect(placeholder.message).toContain("placeholder")

		const short = yield* Effect.flip(
			buildSession({ MAPLE_AUTH_MODE: "self_hosted", MAPLE_ROOT_PASSWORD: "fifteen-chars!!" }),
		)
		expect(short.message).toContain("at least 16 characters")

		// starts self-hosted with a generated root password
		const exit = yield* Effect.exit(
			buildSession({
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "q3V9n0bS1xYp4LmK8rT2wZcA",
			}),
		)
		expect(Exit.isSuccess(exit)).toBe(true)
	}),
)
