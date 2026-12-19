import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { assert, describe, expect, it } from "vitest"
import {
	configKeysEnv,
	derived,
	optionalPlain,
	plainWithDefault,
	PRD_LOCKSTEP_REVISION_SERVICES,
	selfObservabilityEnv,
} from "./env.ts"

import { ClerkJwtKey } from "./secrets.ts"

/**
 * These groups replaced per-worker copies of the same expressions. The parity
 * blocks below reconstruct the OLD expressions verbatim (from the pre-refactor
 * `apps/api` and `apps/alerting` stack files, with the `process.env` lookup
 * swapped for an explicit record) and assert the group produces an identical
 * result — that equivalence, not the group's internals, is what keeps a
 * deploy's Worker bindings unchanged.
 *
 * Everything runs against an explicit `ConfigProvider` rather than by mutating
 * `process.env`, which is also the point of the refactor: alchemy resolves
 * config through a provider layered over `.env` / `--env-file`, so that is the
 * path worth testing.
 */

type Env = Record<string, string>

const run = <A>(config: Config.Config<A>, env: Env): A =>
	Effect.runSync(config.parse(ConfigProvider.fromUnknown(env)))

describe("primitives", () => {
	it("resolves a value present only in the provider, not in process.env", () => {
		// The regression this refactor exists to prevent: alchemy layers
		// `fromDotEnv(.env / --env-file)` over `fromEnv()` and never copies those
		// values into process.env, so a process.env read would miss this entirely.
		expect("MAPLE_ENDPOINT" in process.env).toBe(false)
		expect(run(optionalPlain("MAPLE_ENDPOINT"), { MAPLE_ENDPOINT: "https://from-dotenv" })).toEqual({
			MAPLE_ENDPOINT: "https://from-dotenv",
		})
	})

	it("redacts optional secrets", () => {
		const record = run(ClerkJwtKey.optional, { CLERK_JWT_KEY: "jwt-secret" })
		// oxlint-disable-next-line typescript/no-base-to-string -- asserts Redacted's runtime toString hides the value.
		expect(String(record.CLERK_JWT_KEY)).not.toContain("jwt-secret")
		const secret = record.CLERK_JWT_KEY
		assert.isDefined(secret)
		expect(Redacted.value(secret)).toBe("jwt-secret")

		// plainWithDefault also falls back for a blank value, unlike Config.withDefault
		expect.soft(run(plainWithDefault("MAPLE_AUTH_MODE", "self_hosted"), {})).toEqual({
			MAPLE_AUTH_MODE: "self_hosted",
		})
		expect
			.soft(run(plainWithDefault("MAPLE_AUTH_MODE", "self_hosted"), { MAPLE_AUTH_MODE: "  " }))
			.toEqual({
				MAPLE_AUTH_MODE: "self_hosted",
			})
		expect
			.soft(run(plainWithDefault("MAPLE_AUTH_MODE", "self_hosted"), { MAPLE_AUTH_MODE: "clerk" }))
			.toEqual({ MAPLE_AUTH_MODE: "clerk" })

		// derived ignores the provider — that is the whole point of it
		expect.soft(run(derived("MAPLE_ENVIRONMENT", "pr-42"), { MAPLE_ENVIRONMENT: "production" })).toEqual({
			MAPLE_ENVIRONMENT: "pr-42",
		})
	})
})

describe("selfObservabilityEnv", () => {
	const base = { MAPLE_OTEL_INGEST_KEY: "maple_ak_test" }

	it("binds the ingest key redacted, under the MAPLE_INGEST_KEY name", () => {
		{
			const env = run(selfObservabilityEnv({ kind: "prd" }), base)
			expect.soft(Redacted.value(env.MAPLE_INGEST_KEY as Redacted.Redacted)).toBe("maple_ak_test")
			expect.soft("MAPLE_OTEL_INGEST_KEY" in env).toBe(false)
		}
		{
			// still binds the ingest key on a dev stage when one is set
			const env = run(selfObservabilityEnv({ kind: "dev", name: "x" }), base)
			expect.soft(Redacted.value(env.MAPLE_INGEST_KEY as Redacted.Redacted)).toBe("maple_ak_test")
			expect.soft("MAPLE_OTEL_INGEST_KEY" in env).toBe(false)
		}
	})
})

describe("configKeysEnv", () => {
	const keys = [
		{ name: "SLACK_CLIENT_ID", secret: false },
		{ name: "SLACK_CLIENT_SECRET", secret: true },
	]

	it("binds secret keys redacted and plain keys as strings", () => {
		const env = run(configKeysEnv(keys), { SLACK_CLIENT_ID: "id", SLACK_CLIENT_SECRET: "shh" })
		expect(env.SLACK_CLIENT_ID).toBe("id")
		assert(Redacted.isRedacted(env.SLACK_CLIENT_SECRET))
		expect(Redacted.value(env.SLACK_CLIENT_SECRET)).toBe("shh")
	})
})

/**
 * The alert rule this pins lives in the Maple database, not in this repo, so
 * these assertions are the only thing standing between a stack change and a
 * rule that silently stops matching production.
 */
describe("the prd revision lockstep the skew alert depends on", () => {
	it("covers exactly the services that deploy together and stamp a revision", () => {
		// If this fails you changed which services ship in one `alchemy deploy
		// --stage prd`. Edit the SQL of the "Prod revision skew — a Worker missed
		// the deploy" rule (2a6e9529-5f73-4478-9fa0-432904ff15c8) to match, THEN
		// update this list. Out of sync, the rule either pages forever on a
		// service that no longer ships with the rest, or stops covering one
		// that does.
		expect([...PRD_LOCKSTEP_REVISION_SERVICES]).toStrictEqual([
			"alerting",
			"maple-ai",
			"electric-sync",
			"maple-api",
			"maple-web",
		])
	})
})
