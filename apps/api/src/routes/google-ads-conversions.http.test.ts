import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Context, Effect, Layer, Option, Redacted } from "effect"
import { HttpRouter } from "effect/http"
import { GoogleAdsConversionsPassword } from "@maple/infra/secrets"
import { Env } from "@maple/backend/platform/Env"
import { AdConversionsService } from "@maple/backend/services/ad-conversions/AdConversionsService"
import {
	SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS,
	SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS,
	SelfHostedLoginRateLimiter,
} from "@maple/backend/services/auth/SelfHostedLoginRateLimiter"
import { OrganizationRegionService } from "@maple/backend/services/org/OrganizationRegionService"
import { GOOGLE_ADS_CONVERSIONS_PATH, GoogleAdsConversionsRoute } from "./google-ads-conversions.http"

const PASSWORD = "s3cret-for-google"

const conversions = Layer.mock(AdConversionsService)({
	listForExport: () =>
		Effect.succeed([
			{ conversion: "signup", clickType: "gclid", clickId: "Cj0K_ada", convertedAt: 1_764_000_000_000 },
		]),
})

const envLayer = Env.layer.pipe(
	Layer.provide(
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				TINYBIRD_HOST: "https://api.tinybird.co",
				TINYBIRD_TOKEN: "test-token",
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
				MAPLE_DEFAULT_ORG_ID: "default",
				MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			}),
		),
	),
)

const handlerFor = (password: Option.Option<string>, region: "us" | "eu" = "us") =>
	HttpRouter.toWebHandler(
		GoogleAdsConversionsRoute.pipe(
			Layer.provide(conversions),
			Layer.provide(SelfHostedLoginRateLimiter.layer.pipe(Layer.provide(envLayer))),
			Layer.provide(
				Layer.succeed(OrganizationRegionService, {
					region,
					ensureServedHere: () => Effect.void,
					servedHere: () => Effect.succeed("here"),
					forget: () => Effect.void,
				}),
			),
			Layer.provide(
				Layer.succeed(
					GoogleAdsConversionsPassword,
					Option.map(password, (v) => Redacted.make(v)),
				),
			),
		),
		{ disableLogger: true },
	)

const basic = (user: string, password: string) => `Basic ${btoa(`${user}:${password}`)}`

const get = (
	handler: (request: Request, context: Context.Context<never>) => Promise<Response>,
	authorization?: string,
	extraHeaders: Record<string, string> = {},
) =>
	Effect.promise(() =>
		handler(
			new Request(`http://api.localhost${GOOGLE_ADS_CONVERSIONS_PATH}`, {
				headers: authorization === undefined ? extraHeaders : { authorization, ...extraHeaders },
			}),
			Context.empty(),
		),
	)

describe("GoogleAdsConversionsRouter", () => {
	it.live("serves the CSV to Google's username and password only", () =>
		Effect.gen(function* () {
			const { handler, dispose } = handlerFor(Option.some(PASSWORD))
			yield* Effect.gen(function* () {
				const missing = yield* get(handler)
				assert.strictEqual(missing.status, 401)
				assert.strictEqual(missing.headers.get("www-authenticate"), 'Basic realm="maple"')
				assert.strictEqual((yield* get(handler, basic("google-ads", "wrong"))).status, 401)
				assert.strictEqual((yield* get(handler, basic("someone", PASSWORD))).status, 401)
				assert.strictEqual((yield* get(handler, "Basic !!not-base64")).status, 401)
				assert.strictEqual((yield* get(handler, `Bearer ${PASSWORD}`)).status, 401)

				const ok = yield* get(handler, basic("google-ads", PASSWORD))
				assert.strictEqual(ok.status, 200)
				assert.include(ok.headers.get("content-type") ?? "", "text/csv")
				assert.strictEqual(ok.headers.get("cache-control"), "no-store")
				assert.include(
					yield* Effect.promise(() => ok.text()),
					"Cj0K_ada,Sign-up (server),2025-11-24 16:00:00+0000,,",
				)
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}),
	)

	it.live("503s while the password is unset and 404s outside the default region", () =>
		Effect.gen(function* () {
			const unset = handlerFor(Option.none())
			assert.strictEqual((yield* get(unset.handler, basic("google-ads", PASSWORD))).status, 503)
			yield* Effect.promise(unset.dispose)
			const eu = handlerFor(Option.some(PASSWORD), "eu")
			assert.strictEqual((yield* get(eu.handler, basic("google-ads", PASSWORD))).status, 404)
			yield* Effect.promise(eu.dispose)
		}),
	)

	it.live("rate-limits repeated unauthenticated floods without blocking valid Basic auth exports", () =>
		Effect.gen(function* () {
			const { handler, dispose } = handlerFor(Option.some(PASSWORD))
			yield* Effect.gen(function* () {
				for (let i = 0; i < SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS; i++) {
					assert.strictEqual((yield* get(handler, basic("google-ads", "wrong"))).status, 401)
				}
				const limited = yield* get(handler, basic("google-ads", "wrong"))
				assert.strictEqual(limited.status, 429)
				assert.isAbove(Number(limited.headers.get("retry-after")), 0)

				// Valid Basic auth still succeeds even after unauthenticated attempts are throttled.
				const authed = yield* get(handler, basic("google-ads", PASSWORD))
				assert.strictEqual(authed.status, 200)
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}),
	)

	it.live("rate-limits rotating-IP unauthenticated floods globally without blocking valid exports", () =>
		Effect.gen(function* () {
			const { handler, dispose } = handlerFor(Option.some(PASSWORD))
			yield* Effect.gen(function* () {
				for (let i = 0; i < SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS; i++) {
					const res = yield* get(handler, basic("google-ads", "wrong"), {
						"cf-connecting-ip": `203.0.113.${i + 1}`,
						"cf-ray": "test-ray",
					})
					assert.strictEqual(res.status, 401)
				}
				const limited = yield* get(handler, basic("google-ads", "wrong"), {
					"cf-connecting-ip": "198.51.100.99",
					"cf-ray": "test-ray",
				})
				assert.strictEqual(limited.status, 429)
				assert.isAbove(Number(limited.headers.get("retry-after")), 0)

				const authed = yield* get(handler, basic("google-ads", PASSWORD), {
					"cf-connecting-ip": "198.51.100.100",
					"cf-ray": "test-ray",
				})
				assert.strictEqual(authed.status, 200)
			}).pipe(Effect.ensuring(Effect.promise(dispose)))
		}),
	)
})
