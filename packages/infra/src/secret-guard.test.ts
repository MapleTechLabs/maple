import { Stage } from "alchemy/Stage"
import {
	Array as Arr,
	Config,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Option,
	Record as Rec,
	Redacted,
	Schema,
	String as Str,
} from "effect"
import { assert, describe, expect, it } from "vitest"
import { resolveAs, resolveDerived, resolveWorkerEnv, withSecretGuard } from "./secret-guard.ts"
import { clickHousePasswordSlotKeys, isDerivedSecret } from "./secret-slot-keys.ts"
import * as Catalog from "./secrets.ts"
import {
	IngestKeyDecryptionKeys,
	IngestKeyEncryptionKey,
	OpenRouterApiKey,
	OtelIngestKey,
	StripeSecretKey,
} from "./secrets.ts"

type Env = Record<string, string>

/** Run a deploy-side effect against `env`, through the env-backed provider a deploy reads. */
const run = <A, E>(effect: Effect.Effect<A, E>, env: Env) =>
	Effect.runSync(
		Effect.exit(
			Effect.provideService(effect, ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
		),
	)

/** Why a deploy-side effect failed: the `ConfigError`'s cause and its message. */
const failure = <A>(effect: Effect.Effect<A, Config.ConfigError>, env: Env) => {
	const exit = run(Effect.flip(effect), env)
	assert(Exit.isSuccess(exit), "expected the deploy to be refused")
	return { cause: exit.value.cause._tag, message: exit.value.message }
}

const reveal = (env: Record<string, unknown>) =>
	Rec.map(env, (value) => (Redacted.isRedacted(value) ? Redacted.value(value) : value))

const STRIPE = { STRIPE_SECRET_KEY: "sk_test_1" }
const NOT_GRANTED = "landing may not read STRIPE_SECRET_KEY"
const NO_SCOPE = "STRIPE_SECRET_KEY was read outside a deployable's scope"

describe("the catalog", () => {
	it("declares each source key and each bound name once", () => {
		const secrets = Rec.values(Catalog)
		expect(new Set(Arr.map(secrets, (secret) => secret.envKey)).size).toBe(secrets.length)
		expect(new Set(Arr.map(secrets, (secret) => secret.boundAs)).size).toBe(secrets.length)
	})
})

it("a secret's deploy bindings", () => {
	{
		// binds a set value trimmed, and omits an unset or blank one
		const set = run(resolveAs("api", StripeSecretKey.optional), { STRIPE_SECRET_KEY: " sk_test_1 " })
		assert(Exit.isSuccess(set))
		expect.soft(reveal(set.value)).toEqual({ STRIPE_SECRET_KEY: "sk_test_1" })

		const blank = run(resolveAs("api", StripeSecretKey.optional), { STRIPE_SECRET_KEY: "  " })
		assert(Exit.isSuccess(blank))
		expect.soft(blank.value).toEqual({})
	}

	// fails the deploy when a required value is missing, as a missing value and not a refusal
	expect.soft(failure(resolveAs("api", StripeSecretKey.required), {}).cause).toBe("SchemaError")

	{
		// binds under the name the Worker reads, not the source key
		const exit = run(resolveAs("web", OtelIngestKey.required), { MAPLE_OTEL_INGEST_KEY: "maple_pk_1" })
		assert(Exit.isSuccess(exit))
		expect.soft(reveal(exit.value)).toEqual({ MAPLE_INGEST_KEY: "maple_pk_1" })
	}
	{
		// hands the bare value to a deployable that stores it elsewhere
		const exit = run(resolveAs("scraper", OtelIngestKey.requiredValue), {
			MAPLE_OTEL_INGEST_KEY: "maple_pk_1",
		})
		assert(Exit.isSuccess(exit))
		expect.soft(Redacted.value(exit.value)).toBe("maple_pk_1")

		const unset = run(resolveAs("scraper", OtelIngestKey.optionalValue), {})
		assert(Exit.isSuccess(unset))
		expect.soft(unset.value).toEqual(Option.none())
	}
})

describe("the catalog as a default-deny guard", () => {
	it("resolves a secret for a deployable the catalog grants it to", () => {
		const exit = run(resolveAs("api", StripeSecretKey.required), STRIPE)
		assert(Exit.isSuccess(exit))
		expect.soft(reveal(exit.value)).toEqual(STRIPE)

		// refuses a deployable the catalog does not grant it to, even an optional read
		expect
			.soft(failure(resolveAs("landing", StripeSecretKey.required), STRIPE).message)
			.toContain(NOT_GRANTED)
		expect
			.soft(failure(resolveAs("landing", StripeSecretKey.optional), STRIPE).message)
			.toContain(NOT_GRANTED)

		// refuses the same key read by name, so a plain read is no way around it
		const byName = Config.option(Config.String("STRIPE_SECRET_KEY"))
		expect.soft(failure(resolveAs("landing", byName), STRIPE).message).toContain(NOT_GRANTED)
	})

	const splitReads: ReadonlyArray<readonly [string, Config.Config<unknown>]> = [
		["a nested key", Config.String("KEY").pipe(Config.nested("STRIPE_SECRET"))],
		["path segments", Config.schema(Schema.String, ["STRIPE", "SECRET", "KEY"])],
		["a struct field", Config.schema(Schema.Struct({ KEY: Schema.String }), ["STRIPE", "SECRET"])],
	]

	it("guards split keys joined by the environment provider", () => {
		for (const [_, split] of splitReads) {
			// Granted, the split path does reach the secret, so the refusal below is the guard's.
			expect.soft(Exit.isSuccess(run(resolveAs("api", split), STRIPE)), String(_)).toBe(true)
			expect
				.soft(failure(resolveAs("landing", split), STRIPE).message, String(_))
				.toContain(NOT_GRANTED)
		}
	})

	it("refuses a secret read outside any deployable's scope once the stack is guarded", () => {
		{
			// How a stack file reads config inline, with no deployable named.
			const unscoped = Effect.gen(function* () {
				const bound = yield* StripeSecretKey.optional
				return reveal(bound)
			})
			expect.soft(failure(withSecretGuard(unscoped), STRIPE).message).toContain(NO_SCOPE)
		}
		{
			// still resolves a granted secret inside a guarded stack
			const exit = run(withSecretGuard(resolveAs("api", StripeSecretKey.required)), STRIPE)
			assert(Exit.isSuccess(exit))
			expect.soft(reveal(exit.value)).toEqual(STRIPE)
		}
		{
			// leaves config that is not a secret alone, with no deployable named
			const plain = Effect.gen(function* () {
				const provider = yield* Config.String("MAPLE_LLM_PROVIDER")
				return { provider }
			})
			const exit = run(withSecretGuard(plain), { MAPLE_LLM_PROVIDER: "openrouter" })
			assert(Exit.isSuccess(exit))
			expect.soft(exit.value).toEqual({ provider: "openrouter" })
		}
	})
})

describe("a value derived from a secret", () => {
	const key = (fill: number) => Buffer.alloc(32, fill).toString("base64")
	const MASTER = { MAPLE_INGEST_KEY_ENCRYPTION_KEY: key(5), MAPLE_INGEST_KEY_DECRYPTION_KEYS: key(6) }
	const masters = Config.all({
		primary: IngestKeyEncryptionKey.requiredValue,
		decryptOnly: IngestKeyDecryptionKeys.optionalValue,
	})
	const derive = clickHousePasswordSlotKeys

	it("hands a derivedFor deployable only what the derivation mints", () => {
		{
			const exit = run(withSecretGuard(resolveDerived("ingest", masters, derive)), MASTER)
			assert(Exit.isSuccess(exit))
			expect.soft(isDerivedSecret(exit.value)).toBe(true)
			const value = Redacted.value(exit.value.value)
			expect.soft(Str.startsWith("IGjfnBNl:")(value)).toBe(true)
			expect.soft(value).not.toContain(key(5))
			expect.soft(value).not.toContain(key(6))
		}
		{
			// refuses a derive that hands the secret back instead of a derivation
			const leak = (value: {
				primary: Redacted.Redacted
				decryptOnly: Option.Option<Redacted.Redacted>
			}) => Effect.succeed(value)
			// @ts-expect-error resolveDerived accepts only a value a derivation minted
			const exit = run(withSecretGuard(resolveDerived("ingest", masters, leak)), MASTER)
			assert(Exit.isFailure(exit))
			expect.soft(String(exit.cause)).toContain("was handed a value no derivation minted")
		}
		{
			// refuses that deployable the raw value, however it is read
			const derivedOnly = "ingest may receive only a value derived from MAPLE_INGEST_KEY_ENCRYPTION_KEY"
			expect
				.soft(failure(resolveAs("ingest", IngestKeyEncryptionKey.requiredValue), MASTER).message)
				.toContain(derivedOnly)
			expect
				.soft(
					failure(resolveAs("ingest", Config.String("MAPLE_INGEST_KEY_ENCRYPTION_KEY")), MASTER)
						.message,
				)
				.toContain(derivedOnly)
			expect
				.soft(failure(resolveAs("ingest", IngestKeyDecryptionKeys.optionalValue), MASTER).message)
				.toContain("ingest may receive only a value derived from MAPLE_INGEST_KEY_DECRYPTION_KEYS")
		}

		// refuses a derived read by a deployable the secret does not list in derivedFor
		expect
			.soft(
				failure(
					resolveDerived("landing", masters, () => Effect.die("unreached")),
					MASTER,
				).message,
			)
			.toContain("landing may not read MAPLE_INGEST_KEY_ENCRYPTION_KEY")
		expect
			.soft(
				failure(
					resolveDerived("ingest", StripeSecretKey.required, () => Effect.die("unreached")),
					STRIPE,
				).message,
			)
			.toContain("ingest may not read STRIPE_SECRET_KEY")
	})
})

describe("where a secret may be held", () => {
	const WEBHOOK_SECRET = { CLERK_WEBHOOK_SECRET: "whsec_1" }
	const PREVIEW_EXCLUDED_DEV_SECRETS = {
		CLERK_WEBHOOK_SECRET: "whsec_clerk",
		AUTUMN_WEBHOOK_SECRET: "whsec_autumn",
		MAPLE_SUPPORT_SLACK_BOT_TOKEN: "xoxb-support",
		GOOGLE_ADS_CONVERSIONS_PASSWORD: "ads-password",
	}
	const deploy = (env: Env, stage?: string) =>
		run(
			stage === undefined
				? withSecretGuard(Effect.void)
				: Effect.provideService(withSecretGuard(Effect.void), Stage, stage),
			env,
		)
	const stageFailure = (env: Env, stage: string) =>
		failure(Effect.provideService(withSecretGuard(Effect.void), Stage, stage), env)

	it("fails a deploy whose loaded environment holds a secret the catalog keeps out of it", () => {
		const refused = failure(withSecretGuard(Effect.void), {
			...WEBHOOK_SECRET,
			INFISICAL_ENV_SLUG: "preview",
		})
		expect.soft(refused.cause).toBe("SourceError")
		expect.soft(refused.message).toContain("The preview environment holds CLERK_WEBHOOK_SECRET")

		// deploys where the catalog allows it, a blank value anywhere, and with no environment named
		expect.soft(Exit.isSuccess(deploy({ ...WEBHOOK_SECRET, INFISICAL_ENV_SLUG: "dev" }))).toBe(true)
		expect
			.soft(Exit.isSuccess(deploy({ CLERK_WEBHOOK_SECRET: " ", INFISICAL_ENV_SLUG: "preview" })))
			.toBe(true)
		// A local `bun dev`, on `.env.local`.
		expect.soft(Exit.isSuccess(deploy(WEBHOOK_SECRET))).toBe(true)

		// refuses an environment the catalog does not know
		expect.soft(Exit.isFailure(deploy({ INFISICAL_ENV_SLUG: "staging" }))).toBe(true)

		// enforces preview rules on pr-<n> stages even when dev is loaded or INFISICAL_ENV_SLUG is unset
		const withDevSlug = stageFailure(
			{ ...PREVIEW_EXCLUDED_DEV_SECRETS, INFISICAL_ENV_SLUG: "dev" },
			"pr-42",
		)
		expect.soft(withDevSlug.cause).toBe("SourceError")
		expect
			.soft(withDevSlug.message)
			.toContain("Stage pr-42 (preview) cannot deploy while the dev environment holds")
		for (const key of Rec.keys(PREVIEW_EXCLUDED_DEV_SECRETS)) {
			expect.soft(withDevSlug.message).toContain(key)
		}

		const withoutSlug = stageFailure(WEBHOOK_SECRET, "pr-42")
		expect.soft(withoutSlug.cause).toBe("SourceError")
		expect
			.soft(withoutSlug.message)
			.toContain("Stage pr-42 (preview) cannot deploy while the environment holds CLERK_WEBHOOK_SECRET")

		// A pr stage with dev loaded and no preview-excluded secrets (or blank values) still deploys.
		expect
			.soft(
				Exit.isSuccess(
					deploy(
						{
							PREVIEW_SIGNIN_KEY: "preview-key",
							CLERK_WEBHOOK_SECRET: " ",
							INFISICAL_ENV_SLUG: "dev",
						},
						"pr-42",
					),
				),
			)
			.toBe(true)
		expect
			.soft(
				Exit.isSuccess(
					deploy({ PREVIEW_SIGNIN_KEY: "preview-key", INFISICAL_ENV_SLUG: "preview" }, "pr-42"),
				),
			)
			.toBe(true)

		// enforces prod and prod-eu rules from the stage even when INFISICAL_ENV_SLUG is unset
		const prdPreviewKey = stageFailure({ PREVIEW_SIGNIN_KEY: "preview-key" }, "prd")
		expect.soft(prdPreviewKey.cause).toBe("SourceError")
		expect.soft(prdPreviewKey.message).toContain("Stage prd (prod)")
		expect.soft(prdPreviewKey.message).toContain("PREVIEW_SIGNIN_KEY")

		const euGoogleAds = stageFailure({ GOOGLE_ADS_CONVERSIONS_PASSWORD: "ads-password" }, "prd-eu")
		expect.soft(euGoogleAds.cause).toBe("SourceError")
		expect.soft(euGoogleAds.message).toContain("Stage prd-eu (prod-eu)")
		expect.soft(euGoogleAds.message).toContain("GOOGLE_ADS_CONVERSIONS_PASSWORD")
	})

	it("refuses prod/non-prod and cross-region INFISICAL_ENV_SLUG mismatches against the stage", () => {
		expect
			.soft(stageFailure({ INFISICAL_ENV_SLUG: "prod" }, "pr-42").message)
			.toContain("Stage pr-42 cannot deploy with the prod environment loaded")
		expect
			.soft(stageFailure({ INFISICAL_ENV_SLUG: "prod-eu" }, "dev_alice").message)
			.toContain("Stage dev_alice cannot deploy with the prod-eu environment loaded")
		expect
			.soft(stageFailure({ INFISICAL_ENV_SLUG: "dev" }, "prd").message)
			.toContain("Stage prd expects the prod environment, but INFISICAL_ENV_SLUG is dev")
		expect
			.soft(stageFailure({ INFISICAL_ENV_SLUG: "prod" }, "prd-eu").message)
			.toContain("Stage prd-eu expects the prod-eu environment, but INFISICAL_ENV_SLUG is prod")

		// leaves local dev stages on .env.local alone when INFISICAL_ENV_SLUG is unset, and checks dev when set
		expect.soft(Exit.isSuccess(deploy({ ...WEBHOOK_SECRET, ...STRIPE }, "dev_alice"))).toBe(true)
		expect
			.soft(stageFailure({ ...STRIPE, INFISICAL_ENV_SLUG: "dev" }, "dev_alice").message)
			.toContain("The dev environment holds STRIPE_SECRET_KEY")
		expect
			.soft(Exit.isSuccess(deploy({ ...WEBHOOK_SECRET, INFISICAL_ENV_SLUG: "dev" }, "dev_alice")))
			.toBe(true)

		// refuses an invalid stage name as a ConfigError
		const refused = stageFailure({}, "staging")
		expect.soft(refused.cause).toBe("SourceError")
		expect.soft(refused.message).toContain('"staging" stage was removed')
	})
})

describe("a Worker's resolved env", () => {
	const env = { OPENROUTER_API_KEY: "sk-or-1" }

	it("refuses a catalog secret that would be bound as a plain-text var", () => {
		const asPlainText = Config.String("OPENROUTER_API_KEY").pipe(
			Config.map((value) => ({ OPENROUTER_API_KEY: value })),
		)
		expect
			.soft(failure(resolveWorkerEnv("ai", asPlainText), env).message)
			.toContain("ai would bind OPENROUTER_API_KEY as plain text")

		// accepts the same secret bound through its class
		const exit = run(resolveWorkerEnv("ai", OpenRouterApiKey.required), env)
		assert(Exit.isSuccess(exit))
		expect.soft(reveal(exit.value)).toEqual(env)
	})
})

describe("a secret at runtime", () => {
	/** The Worker's env as its `ConfigProvider`, the way `workerEnvLayer` provides it. */
	const workerEnv = (env: Env) => Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
	const stripeKey = (env: Env) =>
		Effect.runSync(
			StripeSecretKey.useSync((bound) => bound).pipe(
				Effect.provide(StripeSecretKey.layer.pipe(workerEnv(env))),
			),
		)
	const otelKey = (env: Env) =>
		Effect.runSync(
			OtelIngestKey.useSync((bound) => bound).pipe(
				Effect.provide(OtelIngestKey.layer.pipe(workerEnv(env))),
			),
		)

	it("is the bound value, and absent when the Worker was not given one", () => {
		expect.soft(Option.map(stripeKey(STRIPE), Redacted.value)).toEqual(Option.some("sk_test_1"))
		expect.soft(stripeKey({})).toEqual(Option.none())

		// is read under the name the deploy bound it as, not its source key
		expect
			.soft(Option.map(otelKey({ MAPLE_INGEST_KEY: "maple_pk_1" }), Redacted.value))
			.toEqual(Option.some("maple_pk_1"))
		expect.soft(otelKey({ MAPLE_OTEL_INGEST_KEY: "maple_pk_1" })).toEqual(Option.none())

		// carries its name, so a log line says which secret it was
		expect.soft(Option.getOrThrow(stripeKey(STRIPE)).label).toBe("STRIPE_SECRET_KEY")
	})
})
