// SAFETY-FILE: JSON in this test is emitted by the route under test before its fields are asserted.
import { describe, expect, it } from "@effect/vitest"
import { ApiSchemaErrors, ApiUnexpectedErrors, AuthPublicApiGroup } from "@maple/domain/http"
import { ConfigProvider, Context, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend/http/error-boundary"
import { Env } from "@maple/backend/platform/Env"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { CliDeviceAuthService } from "@maple/backend/services/auth/CliDeviceAuthService"
import { PreviewSignInService } from "@maple/backend/services/auth/PreviewSignInService"
import {
	SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS,
	SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS,
	SelfHostedLoginRateLimiter,
} from "@maple/backend/services/auth/SelfHostedLoginRateLimiter"
import { PreviewSignInInvalidKeyError } from "@maple/domain/http"
import { Effect } from "effect"
import { HttpAuthPublicLive } from "./auth.http"

class AuthPublicOnlyApi extends HttpApi.make("MapleApi")
	.add(AuthPublicApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const ROOT_PASSWORD = "test-root-password"

const configLive = (extra: Readonly<Record<string, string>> = {}) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			...extra,
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: ROOT_PASSWORD,
			MAPLE_SESSION_SIGNING_SECRET: "test-session-signing-secret",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

// No rate-limit binding is provided, so the route runs on the in-process limit.
const makeHarness = (extraConfig: Readonly<Record<string, string>> = {}) => {
	const routes = HttpApiBuilder.layer(AuthPublicOnlyApi).pipe(
		Layer.provide(HttpAuthPublicLive),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provide(
			Layer.mergeAll(
				AuthService.layer,
				SelfHostedLoginRateLimiter.layer,
				Layer.mock(CliDeviceAuthService)({}),
				Layer.mock(PreviewSignInService)({
					signIn: () => Effect.fail(new PreviewSignInInvalidKeyError({ message: "Invalid key" })),
				}),
			),
		),
		Layer.provide(Env.layer),
		Layer.provide(configLive(extraConfig)),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)

	const login = async (password: string, headers: Record<string, string> | string) => {
		const extraHeaders =
			typeof headers === "string" ? { "cf-connecting-ip": headers, "cf-ray": "test-ray" } : headers
		// SAFETY: the handler's second argument is the Worker environment context,
		// and these routes read nothing out of it.
		const response = await handler(
			new Request("http://maple.test/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json", ...extraHeaders },
				body: JSON.stringify({ password }),
			}),
			Context.empty(),
		)
		return {
			status: response.status,
			retryAfter: response.headers.get("retry-after"),
			body: JSON.parse(await response.text()) as Record<string, unknown>,
		}
	}

	const previewSignIn = async (key: string, ip: string) => {
		const response = await handler(
			new Request("http://maple.test/api/auth/preview/sign-in", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"cf-connecting-ip": ip,
					"cf-ray": "test-ray",
				},
				body: JSON.stringify({ key }),
			}),
			Context.empty(),
		)
		return {
			status: response.status,
			retryAfter: response.headers.get("retry-after"),
			body: JSON.parse(await response.text()) as Record<string, unknown>,
		}
	}

	const products = async () => {
		const response = await handler(new Request("http://maple.test/api/auth/products"), Context.empty())
		return {
			status: response.status,
			cacheControl: response.headers.get("cache-control"),
			body: JSON.parse(await response.text()) as unknown,
		}
	}

	return { login, previewSignIn, products, dispose }
}

describe("POST /api/auth/login", () => {
	it("refuses a client with 429 and Retry-After once it is over the attempt limit", async () => {
		const harness = makeHarness()
		try {
			for (let attempt = 0; attempt < SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS; attempt++) {
				const response = await harness.login("wrong-password-guess", "203.0.113.7")
				expect(response.status).toBe(401)
			}
			const refused = await harness.login(ROOT_PASSWORD, "203.0.113.7")
			expect(refused.status).toBe(429)
			expect(refused.body._tag).toBe("@maple/http/errors/SelfHostedLoginRateLimitError")
			expect(Number(refused.retryAfter)).toBeGreaterThan(0)

			// Another client is unaffected.
			const other = await harness.login(ROOT_PASSWORD, "198.51.100.4")
			expect(other.status).toBe(200)
		} finally {
			await harness.dispose()
		}
	})

	it("signs in with the correct password within the limit", async () => {
		const harness = makeHarness()
		try {
			await harness.login("wrong-password-guess", "203.0.113.7")
			const response = await harness.login(ROOT_PASSWORD, "203.0.113.7")
			expect(response.status).toBe(200)
			expect(typeof response.body.token).toBe("string")
		} finally {
			await harness.dispose()
		}
	})

	it("ignores spoofed cf-connecting-ip without cf-ray and leftmost x-forwarded-for", async () => {
		const harness = makeHarness()
		try {
			// Rotating spoofed cf-connecting-ip without cf-ray collapses to the same bucket.
			for (let attempt = 0; attempt < SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS; attempt++) {
				const response = await harness.login("wrong-password-guess", {
					"cf-connecting-ip": `203.0.113.${attempt + 1}`,
				})
				expect(response.status).toBe(401)
			}
			const refused = await harness.login(ROOT_PASSWORD, { "cf-connecting-ip": "198.51.100.99" })
			expect(refused.status).toBe(429)
		} finally {
			await harness.dispose()
		}

		const xffHarness = makeHarness()
		try {
			// Spoofing leftmost x-forwarded-for while behind the same proxy hop cannot bypass the limit.
			for (let attempt = 0; attempt < SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS; attempt++) {
				const response = await xffHarness.login("wrong-password-guess", {
					"x-forwarded-for": `192.0.2.${attempt + 1}, 203.0.113.50`,
				})
				expect(response.status).toBe(401)
			}
			const refused = await xffHarness.login(ROOT_PASSWORD, {
				"x-forwarded-for": "198.51.100.200, 203.0.113.50",
			})
			expect(refused.status).toBe(429)
		} finally {
			await xffHarness.dispose()
		}
	})

	it("enforces a global failed-attempt budget upfront across rotating IPs without debiting valid logins", async () => {
		const validHarness = makeHarness()
		try {
			// Normal valid logins do not consume the global failure budget.
			for (let attempt = 0; attempt < SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS; attempt++) {
				const ok = await validHarness.login(ROOT_PASSWORD, `198.51.100.${attempt + 1}`)
				expect(ok.status).toBe(200)
			}
			const stillOk = await validHarness.login(ROOT_PASSWORD, "198.51.100.251")
			expect(stillOk.status).toBe(200)
			expect(typeof stillOk.body.token).toBe("string")
		} finally {
			await validHarness.dispose()
		}

		const harness = makeHarness()
		try {
			for (let attempt = 0; attempt < SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS; attempt++) {
				const response = await harness.login("wrong-password-guess", `203.0.113.${attempt + 1}`)
				expect(response.status).toBe(401)
			}
			// Once the global failure budget is exhausted, further guesses from fresh IPs are
			// rejected before credential verification so rotating IPs cannot continue guessing.
			const refusedWrong = await harness.login("wrong-password-guess", "198.51.100.250")
			expect(refusedWrong.status).toBe(429)
			expect(refusedWrong.body._tag).toBe("@maple/http/errors/SelfHostedLoginRateLimitError")
			expect(Number(refusedWrong.retryAfter)).toBeGreaterThan(0)

			const refusedCorrect = await harness.login(ROOT_PASSWORD, "198.51.100.251")
			expect(refusedCorrect.status).toBe(429)
			expect(refusedCorrect.body._tag).toBe("@maple/http/errors/SelfHostedLoginRateLimitError")
			expect(Number(refusedCorrect.retryAfter)).toBeGreaterThan(0)
		} finally {
			await harness.dispose()
		}
	})

	it("rate-limits preview sign-in attempts with 429 and Retry-After", async () => {
		const harness = makeHarness()
		try {
			for (let attempt = 0; attempt < SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS; attempt++) {
				const response = await harness.previewSignIn("wrong-key", "203.0.113.7")
				expect(response.status).toBe(401)
			}
			const throttled = await harness.previewSignIn("wrong-key", "203.0.113.7")
			expect(throttled.status).toBe(429)
			expect(throttled.body._tag).toBe("@maple/http/errors/SelfHostedLoginRateLimitError")
			expect(Number(throttled.retryAfter)).toBeGreaterThan(0)
		} finally {
			await harness.dispose()
		}
	})
})

describe("GET /api/auth/products", () => {
	it("answers without a session with each product's public fields only, cacheable", async () => {
		const harness = makeHarness({
			MAPLE_PRODUCTS: JSON.stringify([
				{
					id: "acme",
					name: "Acme",
					appUrl: "https://app.acme.test",
					emailFromName: "Acme Alerts",
					planIds: ["acme_team"],
					emailMarkUrl: "https://cdn.acme.test/mark.png",
				},
			]),
		})
		try {
			const response = await harness.products()
			expect(response.status).toBe(200)
			expect(response.cacheControl).toBe("public, max-age=300")
			expect(response.body).toEqual({
				products: [
					{
						id: "acme",
						name: "Acme",
						appUrl: "https://app.acme.test",
						markUrl: "https://cdn.acme.test/mark.png",
					},
				],
			})
		} finally {
			await harness.dispose()
		}
	})

	it("lists none when the deploy serves only Maple", async () => {
		const harness = makeHarness()
		try {
			expect((await harness.products()).body).toEqual({ products: [] })
		} finally {
			await harness.dispose()
		}
	})
})
