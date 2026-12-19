import { assert, describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Result, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient, HttpBody, HttpClient, HttpClientError } from "effect/http"
import {
	describeHttpClientError,
	guard,
	parseExternalUrl,
	UrlValidationError,
	validateExternalUrl,
} from "./index"

const rejects = (raw: string) => Result.isFailure(parseExternalUrl(raw))

describe("parseExternalUrl", () => {
	it("checks a hostname with a long internal dot run in linear time", () => {
		const started = performance.now()
		const url = Result.getOrThrow(parseExternalUrl(`https://a${Str.repeat(100_000)(".")}b.example.com/`))
		assert.isBelow(performance.now() - started, 1000)
		assert.strictEqual(url.protocol, "https:")
	})

	it("accepts public https URLs", () => {
		const url = Result.getOrThrow(parseExternalUrl("https://api.example.com/probe"))
		expect(url.hostname).toBe("api.example.com")
	})

	it("accepts public http URLs", () => {
		const url = Result.getOrThrow(parseExternalUrl("http://prom.public.dev:9090/metrics"))
		expect(url.hostname).toBe("prom.public.dev")
	})

	it("rejects non-HTTP schemes", () => {
		for (const raw of [
			"javascript:alert(1)",
			"file:///etc/passwd",
			"ftp://example.com",
			"data:text/html,<script>",
		]) {
			expect(rejects(raw), raw).toBe(true)
		}
	})

	it("rejects private and loopback hosts", () => {
		for (const raw of [
			"http://localhost",
			"http://localhost.localdomain",
			"http://127.0.0.1",
			"http://127.0.0.99/api",
			"http://0.0.0.0",
			"http://10.0.0.1",
			"http://192.168.1.1",
			"http://172.16.0.1",
			"http://172.31.255.255",
			"http://169.254.169.254/latest/meta-data/",
			"http://metadata.google.internal/computeMetadata/v1/",
			"http://[::1]/",
			"http://[fe80::1]/",
			"http://[fc00::1]/",
			"http://[fd12:3456:789a::1]/",
			// IPv4-mapped IPv6: most URL parsers canonicalise these to the hex
			// form (e.g. `[::ffff:7f00:1]` for 127.0.0.1), so match both forms.
			"http://[::ffff:127.0.0.1]/",
			"http://[::ffff:169.254.169.254]/",
			"http://[::ffff:10.0.0.1]/",
			"http://[::ffff:192.168.1.1]/",
			"http://[::ffff:172.20.0.1]/",
			// A trailing dot is the same name fully qualified, but the URL parser keeps
			// it, so a blocklist keyed on the bare name used to miss it entirely.
			"http://localhost./",
			"http://metadata.google.internal./computeMetadata/v1/",
			// The URL parser drops only one trailing dot, so `127.0.0.1..` stays a name.
			"http://127.0.0.1../",
			"http://localhost../",
			// Link-local is fe80::/10, not fe80::/16 — everything up to febf: is in range.
			"http://[fe9f::1]/",
			"http://[fea0::1]/",
			"http://[febf::1]/",
			// Deprecated site-local, still routed on plenty of internal networks.
			"http://[fec0::1]/",
			// Transition mechanisms delivering to an embedded IPv4 address.
			"http://[2002:7f00:1::]/",
			"http://[64:ff9b::7f00:1]/",
			"http://[64:ff9b::169.254.169.254]/",
			// Oracle Cloud metadata, documentation ranges, multicast and reserved.
			"http://192.0.0.192/opc/v1/instance/",
			"http://192.0.2.1/",
			"http://198.51.100.1/",
			"http://203.0.113.1/",
			"http://224.0.0.1/",
			"http://239.255.255.250/",
			"http://240.0.0.1/",
			// Container task metadata (169.254.170.2) sits in the link-local range.
			"http://169.254.170.2/v2/credentials/",
			"http://[fd00:ec2::254]/",
			"http://[fd00::1]/",
			"http://[ff02::1]/",
			// IPv4-compatible, SIIT, NAT64 local-use and Teredo forms.
			"http://[::127.0.0.1]/",
			"http://[::7f00:1]/",
			"http://[::8.8.8.8]/",
			"http://[::ffff:0:127.0.0.1]/",
			"http://[::ffff:0:a9fe:a9fe]/",
			"http://[64:ff9b:1::7f00:1]/",
			"http://[64:ff9b:1::8.8.8.8]/",
			"http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/",
			"http://[0:0:0:0:0:ffff:7f00:1]/",
			// Names that only resolve on a private network.
			"http://db.internal/",
			"http://ip-10-0-0-1.ec2.internal/",
			"http://printer.local/",
			"http://app.localhost/",
			"http://nas.lan/",
			"http://router.home.arpa/",
			"http://api.default.svc.cluster.local/",
			"http://api.default.svc/",
			"http://DB.Internal./",
			"http://internal/",
		]) {
			expect(rejects(raw), raw).toBe(true)
		}
	})

	// The parser's host here is `internal`, not `real.example.com` — the credentials
	// hide the real destination from anyone eyeballing the stored URL.
	it("rejects embedded credentials", () => {
		for (const raw of ["https://real.example.com@localhost/", "https://user:pw@api.example.com/"]) {
			expect(rejects(raw), raw).toBe(true)
		}
	})

	// Public addresses that merely sit near a blocked range must still pass, or
	// the widened patterns would start rejecting legitimate destinations.
	it("accepts public hosts", () => {
		for (const raw of [
			"https://api.example.com./webhook",
			"http://100.63.255.255/",
			"http://100.128.0.1/",
			"http://192.0.1.1/",
			"http://192.1.0.1/",
			"http://198.20.0.1/",
			"http://223.255.255.255/",
			"http://[2001:db8::1]/",
			"http://[2002:808:808::1]/",
			"http://[64:ff9b::808:808]/",
			"http://[::ffff:8.8.8.8]/",
			"http://[2606:4700::1111]/",
			"https://internal.example.com/hook",
			"https://local.example.com/hook",
			"https://svc.example.com/hook",
			// Hostnames that merely start like a blocked range. The IPv4 patterns are
			// prefix matches, so they are only applied to actual address literals.
			"https://10.example.com/hook",
			"https://240.example.com/hook",
			"https://127.acme.io/hook",
			"https://192.168.example.com/hook",
		]) {
			expect(rejects(raw), raw).toBe(false)
		}
	})

	it("rejects empty string", () => {
		expect(rejects("")).toBe(true)
		expect(rejects("   ")).toBe(true)
	})

	it("rejects malformed input", () => {
		expect(rejects("not a url")).toBe(true)
	})
})

describe("validateExternalUrl (Effect)", () => {
	it.effect("fails with UrlValidationError for a private URL", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(validateExternalUrl("http://169.254.169.254"))
			assert.instanceOf(error, UrlValidationError)
			assert.strictEqual(error.reason, "blocked_host")
		}),
	)
})

/** A guarded client whose transport is `fakeFetch`. */
const run = <A, E>(
	fakeFetch: typeof fetch,
	use: (
		client: HttpClient.HttpClient.With<HttpClientError.HttpClientError | UrlValidationError>,
	) => Effect.Effect<A, E>,
) =>
	Effect.flatMap(HttpClient.HttpClient, (client) => use(guard(client))).pipe(
		Effect.provide(FetchHttpClient.layer),
		Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
	)

const urlOf = (input: string | URL | Request) => (input instanceof Request ? input.url : String(input))
const bodyOf = (body: RequestInit["body"]): string =>
	typeof body === "string" ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : ""

describe("guard", () => {
	it.effect("issues the request when the URL is public, with redirect: manual", () =>
		Effect.gen(function* () {
			const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> = []
			const fakeFetch: typeof fetch = async (input, init) => {
				calls.push({ url: urlOf(input), redirect: init?.redirect })
				return new Response("ok", { status: 200 })
			}
			const response = yield* run(fakeFetch, (client) => client.get("https://api.example.com/x"))
			assert.strictEqual(response.status, 200)
			assert.deepStrictEqual(calls, [{ url: "https://api.example.com/x", redirect: "manual" }])
		}),
	)

	it.effect("rejects an internal URL before fetching", () =>
		Effect.gen(function* () {
			let calls = 0
			const fakeFetch: typeof fetch = async () => {
				calls++
				return new Response("ok")
			}
			const error = yield* Effect.flip(
				run(fakeFetch, (client) => client.get("http://169.254.169.254/")),
			)
			assert.instanceOf(error, UrlValidationError)
			assert.strictEqual(calls, 0)
		}),
	)

	it.effect("validates query params added outside the URL string", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const fakeFetch: typeof fetch = async (input) => {
				seen.push(urlOf(input))
				return new Response("ok")
			}
			yield* run(fakeFetch, (client) =>
				client.get("https://api.example.com/metrics", { urlParams: { sig: "s" } }),
			)
			assert.deepStrictEqual(seen, ["https://api.example.com/metrics?sig=s"])
		}),
	)

	it.effect("rejects a redirect to an internal URL", () =>
		Effect.gen(function* () {
			let calls = 0
			const fakeFetch: typeof fetch = async () => {
				calls++
				return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } })
			}
			const error = yield* Effect.flip(
				run(fakeFetch, (client) => client.get("https://api.example.com/x")),
			)
			assert.instanceOf(error, UrlValidationError)
			assert.strictEqual(calls, 1)
		}),
	)

	it.effect("follows a redirect to another public URL, keeping method and body", () =>
		Effect.gen(function* () {
			const seen: Array<{ url: string; method: string | undefined; body: string }> = []
			const fakeFetch: typeof fetch = async (input, init) => {
				seen.push({ url: urlOf(input), method: init?.method, body: bodyOf(init?.body) })
				return seen.length === 1
					? new Response(null, { status: 307, headers: { location: "https://api2.example.com/y" } })
					: new Response("ok", { status: 200 })
			}
			const response = yield* run(fakeFetch, (client) =>
				client.post("https://api1.example.com/x", { body: HttpBody.text("payload") }),
			)
			assert.strictEqual(response.status, 200)
			assert.deepStrictEqual(
				Arr.map(seen, (s) => [s.url, s.method, s.body]),
				[
					["https://api1.example.com/x", "POST", "payload"],
					["https://api2.example.com/y", "POST", "payload"],
				],
			)
		}),
	)

	it.effect("drops credential headers on a cross-origin redirect", () =>
		Effect.gen(function* () {
			const seen: Array<string | null> = []
			const fakeFetch: typeof fetch = async (_url, init) => {
				seen.push(new Headers(init?.headers).get("authorization"))
				return seen.length === 1
					? new Response(null, {
							status: 302,
							headers: { location: "https://attacker.example/steal" },
						})
					: new Response("ok", { status: 200 })
			}
			const response = yield* run(fakeFetch, (client) =>
				client.get("https://api.example.com/metrics", {
					headers: { Authorization: "Bearer scrape-secret", Accept: "text/plain" },
				}),
			)
			assert.strictEqual(response.status, 200)
			assert.deepStrictEqual(seen, ["Bearer scrape-secret", null])
		}),
	)

	it.effect("keeps credential headers on a same-origin redirect", () =>
		Effect.gen(function* () {
			const seen: Array<string | null> = []
			const fakeFetch: typeof fetch = async (_url, init) => {
				seen.push(new Headers(init?.headers).get("authorization"))
				return seen.length === 1
					? new Response(null, { status: 302, headers: { location: "/metrics/v2" } })
					: new Response("ok", { status: 200 })
			}
			yield* run(fakeFetch, (client) =>
				client.get("https://api.example.com/metrics", {
					headers: { Authorization: "Bearer scrape-secret" },
				}),
			)
			assert.deepStrictEqual(seen, ["Bearer scrape-secret", "Bearer scrape-secret"])
		}),
	)

	it.effect("does not restore credentials when a redirect bounces back to the original origin", () =>
		Effect.gen(function* () {
			const seen: Array<string | null> = []
			const hops = ["https://attacker.example/a", "https://api.example.com/back"]
			const fakeFetch: typeof fetch = async (_url, init) => {
				seen.push(new Headers(init?.headers).get("authorization"))
				const location = hops[seen.length - 1]
				return location === undefined
					? new Response("ok", { status: 200 })
					: new Response(null, { status: 302, headers: { location } })
			}
			yield* run(fakeFetch, (client) =>
				client.get("https://api.example.com/metrics", {
					headers: { Authorization: "Bearer scrape-secret" },
				}),
			)
			assert.deepStrictEqual(seen, ["Bearer scrape-secret", null, null])
		}),
	)

	it.effect("a redirect's query replaces the original request's params", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const fakeFetch: typeof fetch = async (input) => {
				seen.push(urlOf(input))
				return seen.length === 1
					? new Response(null, { status: 302, headers: { location: "/next?token=new" } })
					: new Response("ok", { status: 200 })
			}
			yield* run(fakeFetch, (client) =>
				client.get("https://api.example.com/start", { urlParams: { token: "old" } }),
			)
			assert.deepStrictEqual(seen, [
				"https://api.example.com/start?token=old",
				"https://api.example.com/next?token=new",
			])
		}),
	)

	it.effect("returns a redirect with an empty Location instead of re-requesting", () =>
		Effect.gen(function* () {
			let calls = 0
			const fakeFetch: typeof fetch = async () => {
				calls++
				return new Response(null, { status: 302, headers: { location: "" } })
			}
			const response = yield* run(fakeFetch, (client) => client.post("https://api.example.com/hook"))
			assert.strictEqual(response.status, 302)
			assert.strictEqual(calls, 1)
		}),
	)

	it.effect("under HttpClient.withScope, every hop is aborted when the scope closes", () =>
		Effect.gen(function* () {
			const signals: Array<AbortSignal> = []
			const fakeFetch: typeof fetch = async (_url, init) => {
				if (init?.signal) signals.push(init.signal)
				return signals.length === 1
					? new Response("moved", { status: 302, headers: { location: "/next" } })
					: new Response("unread", { status: 200 })
			}
			yield* Effect.flatMap(HttpClient.HttpClient, (client) =>
				guard(HttpClient.withScope(client)).get("https://api.example.com/start"),
			).pipe(
				Effect.scoped,
				Effect.provide(FetchHttpClient.layer),
				Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
			)
			assert.strictEqual(signals.length, 2)
			assert.isTrue(Arr.every(signals, (signal) => signal.aborted))
		}),
	)

	it.effect("caps redirect chains", () =>
		Effect.gen(function* () {
			let calls = 0
			const fakeFetch: typeof fetch = async () => {
				calls++
				return new Response(null, {
					status: 302,
					headers: { location: `https://api${calls}.example.com/r` },
				})
			}
			const error = yield* Effect.flip(
				run(fakeFetch, (client) => client.get("https://api0.example.com/r")),
			)
			assert.instanceOf(error, UrlValidationError)
			assert.strictEqual(error.reason, "too_many_redirects")
			assert.strictEqual(calls, 6)
		}),
	)

	it.effect("aborts the in-flight request when interrupted", () =>
		Effect.gen(function* () {
			let aborted = false
			const fakeFetch: typeof fetch = (_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						aborted = true
						reject(new Error("aborted"))
					})
				})
			const fiber = yield* run(fakeFetch, (client) =>
				client.get("https://api.example.com/slow").pipe(Effect.timeout("10 millis")),
			).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
			yield* TestClock.adjust("10 millis")
			const exit = yield* Fiber.join(fiber)
			assert.isTrue(Exit.isFailure(exit))
			assert.isTrue(aborted)
		}),
	)
})

interface SeenHop {
	readonly url: string
	readonly method: string | undefined
	readonly body: string
	readonly apiKey: string | null
}

/** Records each hop and answers the first with `status` to `location`, the rest with 200. */
const redirectOnce = (status: number, location: string) => {
	const seen: Array<SeenHop> = []
	const fakeFetch: typeof fetch = async (input, init) => {
		seen.push({
			url: urlOf(input),
			method: init?.method,
			body: bodyOf(init?.body),
			apiKey: new Headers(init?.headers).get("x-api-key"),
		})
		return seen.length === 1
			? new Response(null, { status, headers: { location } })
			: new Response("ok", { status: 200 })
	}
	return { seen, fakeFetch }
}

const postThroughStrictGuard = (fakeFetch: typeof fetch) =>
	Effect.flatMap(HttpClient.HttpClient, (client) =>
		guard(client, { strictRedirects: true }).post("https://api.example.com/x", {
			headers: { "X-Api-Key": "probe-secret" },
			body: HttpBody.text("payload"),
		}),
	).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fakeFetch))

const hopsOf = (seen: ReadonlyArray<SeenHop>) =>
	Arr.map(seen, (hop) => [hop.url, hop.method, hop.body, hop.apiKey])

describe("guard with strictRedirects", () => {
	it.effect("drops every configured header and the body on a cross-origin 302", () =>
		Effect.gen(function* () {
			const { seen, fakeFetch } = redirectOnce(302, "https://elsewhere.example/landing")
			const response = yield* postThroughStrictGuard(fakeFetch)
			assert.strictEqual(response.status, 200)
			assert.deepStrictEqual(hopsOf(seen), [
				["https://api.example.com/x", "POST", "payload", "probe-secret"],
				["https://elsewhere.example/landing", "GET", "", null],
			])
		}),
	)

	it.effect("keeps the caller's own headers across origins while dropping the rest", () =>
		Effect.gen(function* () {
			const seen: Array<{ readonly trace: string | null; readonly apiKey: string | null }> = []
			const fakeFetch: typeof fetch = async (_input, init) => {
				const headers = new Headers(init?.headers)
				seen.push({ trace: headers.get("traceparent"), apiKey: headers.get("x-api-key") })
				return seen.length === 1
					? new Response(null, {
							status: 302,
							headers: { location: "https://elsewhere.example/y" },
						})
					: new Response("ok", { status: 200 })
			}
			yield* Effect.flatMap(HttpClient.HttpClient, (client) =>
				guard(client, { strictRedirects: true, ownHeaders: ["Traceparent"] }).get(
					"https://api.example.com/x",
					{ headers: { "X-Api-Key": "probe-secret", traceparent: "00-a-b-01" } },
				),
			).pipe(
				Effect.provide(FetchHttpClient.layer),
				Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
			)
			assert.deepStrictEqual(seen, [
				{ trace: "00-a-b-01", apiKey: "probe-secret" },
				{ trace: "00-a-b-01", apiKey: null },
			])
		}),
	)

	it.effect("replays a cross-origin 307 as a body-less GET without headers", () =>
		Effect.gen(function* () {
			const { seen, fakeFetch } = redirectOnce(307, "https://elsewhere.example/y")
			yield* postThroughStrictGuard(fakeFetch)
			assert.deepStrictEqual(hopsOf(seen)[1], ["https://elsewhere.example/y", "GET", "", null])
		}),
	)

	it.effect("keeps method, body and headers on a same-origin 307", () =>
		Effect.gen(function* () {
			const { seen, fakeFetch } = redirectOnce(307, "/y")
			yield* postThroughStrictGuard(fakeFetch)
			assert.deepStrictEqual(hopsOf(seen)[1], [
				"https://api.example.com/y",
				"POST",
				"payload",
				"probe-secret",
			])
		}),
	)

	it.effect("turns a same-origin 303 into a GET that keeps the headers", () =>
		Effect.gen(function* () {
			const { seen, fakeFetch } = redirectOnce(303, "/status")
			yield* postThroughStrictGuard(fakeFetch)
			assert.deepStrictEqual(hopsOf(seen)[1], [
				"https://api.example.com/status",
				"GET",
				"",
				"probe-secret",
			])
		}),
	)

	it.effect("without the option, forwards non-credential headers cross-origin as before", () =>
		Effect.gen(function* () {
			const { seen, fakeFetch } = redirectOnce(307, "https://elsewhere.example/y")
			yield* run(fakeFetch, (client) =>
				client.post("https://api.example.com/x", {
					headers: { "X-Api-Key": "probe-secret" },
					body: HttpBody.text("payload"),
				}),
			)
			assert.deepStrictEqual(hopsOf(seen)[1], [
				"https://elsewhere.example/y",
				"POST",
				"payload",
				"probe-secret",
			])
		}),
	)
})

/** What the hop after a same-origin redirect looked like on the wire. */
const hopAfterRedirect = (
	status: number,
	send: (
		client: HttpClient.HttpClient.With<HttpClientError.HttpClientError | UrlValidationError>,
		url: string,
		options: { readonly headers: Record<string, string>; readonly body: HttpBody.HttpBody },
	) => Effect.Effect<unknown, HttpClientError.HttpClientError | UrlValidationError>,
) =>
	Effect.gen(function* () {
		const seen: Array<ReadonlyArray<string | null | undefined>> = []
		const fakeFetch: typeof fetch = async (_input, init) => {
			const headers = new Headers(init?.headers)
			seen.push([
				init?.method,
				bodyOf(init?.body),
				headers.get("content-type"),
				headers.get("content-encoding"),
				headers.get("content-language"),
				headers.get("x-api-key"),
			])
			return seen.length === 1
				? new Response(null, { status, headers: { location: "/next" } })
				: new Response("ok", { status: 200 })
		}
		yield* run(fakeFetch, (client) =>
			send(client, "https://api.example.com/x", {
				headers: { "Content-Encoding": "identity", "Content-Language": "en", "X-Api-Key": "k" },
				body: HttpBody.text("payload", "application/json"),
			}),
		)
		return seen[1]
	})

describe("guard redirects follow the fetch standard", () => {
	it.effect("a POST continues as a body-less GET after a 301, 302 or 303", () =>
		Effect.gen(function* () {
			const hops = yield* Effect.forEach([301, 302, 303], (status) =>
				hopAfterRedirect(status, (client, url, options) => client.post(url, options)),
			)
			const bodylessGet = ["GET", "", null, null, null, "k"]
			assert.deepStrictEqual(hops, [bodylessGet, bodylessGet, bodylessGet])
		}),
	)

	it.effect("a PUT keeps its body on a 302 and becomes a GET only on a 303", () =>
		Effect.gen(function* () {
			const hops = yield* Effect.forEach([302, 303], (status) =>
				hopAfterRedirect(status, (client, url, options) => client.put(url, options)),
			)
			assert.deepStrictEqual(hops, [
				["PUT", "payload", "application/json", "identity", "en", "k"],
				["GET", "", null, null, null, "k"],
			])
		}),
	)

	it.effect("a HEAD stays a HEAD after a 303", () =>
		Effect.gen(function* () {
			const hop = yield* hopAfterRedirect(303, (client, url, options) =>
				client.head(url, { headers: options.headers }),
			)
			assert.strictEqual(hop?.[0], "HEAD")
		}),
	)

	it.effect("a POST is replayed with its body after a 307 or 308", () =>
		Effect.gen(function* () {
			const hops = yield* Effect.forEach([307, 308], (status) =>
				hopAfterRedirect(status, (client, url, options) => client.post(url, options)),
			)
			const replayed = ["POST", "payload", "application/json", "identity", "en", "k"]
			assert.deepStrictEqual(hops, [replayed, replayed])
		}),
	)

	it.effect(
		"stripCrossOriginHeaders drops named headers on cross-origin hops but keeps them same-origin",
		() =>
			Effect.gen(function* () {
				const seen: Array<{
					readonly url: string
					readonly method: string | undefined
					readonly body: string
					readonly signature: string | null
					readonly contentType: string | null
				}> = []
				const hops = [
					{ status: 307, location: "/same-origin" },
					{ status: 308, location: "https://www.api.example.com/cross-origin" },
					{ status: 307, location: "https://api.example.com/bounce-back" },
				]
				const fakeFetch: typeof fetch = async (input, init) => {
					const headers = new Headers(init?.headers)
					seen.push({
						url: urlOf(input),
						method: init?.method,
						body: bodyOf(init?.body),
						signature: headers.get("x-maple-signature"),
						contentType: headers.get("content-type"),
					})
					const next = hops[seen.length - 1]
					return next === undefined
						? new Response("ok", { status: 200 })
						: new Response(null, { status: next.status, headers: { location: next.location } })
				}
				const response = yield* Effect.flatMap(HttpClient.HttpClient, (client) =>
					guard(client, {
						rejectMethodDowngrade: true,
						stripCrossOriginHeaders: ["X-Maple-Signature"],
					}).post("https://api.example.com/start", {
						headers: { "X-Maple-Signature": "sig-123" },
						body: HttpBody.text("payload", "application/json"),
					}),
				).pipe(
					Effect.provide(FetchHttpClient.layer),
					Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
				)

				assert.strictEqual(response.status, 200)
				assert.deepStrictEqual(seen, [
					{
						url: "https://api.example.com/start",
						method: "POST",
						body: "payload",
						signature: "sig-123",
						contentType: "application/json",
					},
					{
						url: "https://api.example.com/same-origin",
						method: "POST",
						body: "payload",
						signature: "sig-123",
						contentType: "application/json",
					},
					{
						url: "https://www.api.example.com/cross-origin",
						method: "POST",
						body: "payload",
						signature: null,
						contentType: "application/json",
					},
					{
						url: "https://api.example.com/bounce-back",
						method: "POST",
						body: "payload",
						signature: null,
						contentType: "application/json",
					},
				])
			}),
	)

	it.effect("rejectMethodDowngrade refuses 301/302/303 POST downgrades with typed reason", () =>
		Effect.gen(function* () {
			for (const status of [301, 302, 303]) {
				let calls = 0
				const fakeFetch: typeof fetch = async () => {
					calls += 1
					return new Response(null, {
						status,
						headers: { location: "https://api.example.com/next" },
					})
				}
				const error = yield* Effect.flip(
					Effect.flatMap(HttpClient.HttpClient, (client) =>
						guard(client, { rejectMethodDowngrade: true }).post("https://api.example.com/start", {
							body: HttpBody.text("payload"),
						}),
					).pipe(
						Effect.provide(FetchHttpClient.layer),
						Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
					),
				)
				assert.instanceOf(error, UrlValidationError)
				assert.strictEqual(error.reason, "method_downgrade")
				assert.strictEqual(calls, 1)
			}
		}),
	)

	it.effect("rejectProtocolDowngrade refuses HTTPS-to-HTTP redirects while allowing HTTP-to-HTTPS", () =>
		Effect.gen(function* () {
			let downgradedCalls = 0
			const downgradeFetch: typeof fetch = async () => {
				downgradedCalls += 1
				return new Response(null, {
					status: 308,
					headers: { location: "http://api.example.com/insecure" },
				})
			}
			const error = yield* Effect.flip(
				Effect.flatMap(HttpClient.HttpClient, (client) =>
					guard(client, { rejectProtocolDowngrade: true }).post("https://api.example.com/start", {
						body: HttpBody.text("payload"),
					}),
				).pipe(
					Effect.provide(FetchHttpClient.layer),
					Effect.provideService(FetchHttpClient.Fetch, downgradeFetch),
				),
			)
			assert.instanceOf(error, UrlValidationError)
			assert.strictEqual(error.reason, "protocol_downgrade")
			assert.strictEqual(downgradedCalls, 1)

			let upgradedCalls = 0
			const upgradeFetch: typeof fetch = async () => {
				upgradedCalls += 1
				return upgradedCalls === 1
					? new Response(null, {
							status: 308,
							headers: { location: "https://api.example.com/secure" },
						})
					: new Response("ok", { status: 200 })
			}
			const response = yield* Effect.flatMap(HttpClient.HttpClient, (client) =>
				guard(client, { rejectProtocolDowngrade: true }).post("http://api.example.com/start", {
					body: HttpBody.text("payload"),
				}),
			).pipe(
				Effect.provide(FetchHttpClient.layer),
				Effect.provideService(FetchHttpClient.Fetch, upgradeFetch),
			)
			assert.strictEqual(response.status, 200)
			assert.strictEqual(upgradedCalls, 2)
		}),
	)
})

describe("describeHttpClientError", () => {
	it.effect("redacts the request URL from a transport failure's message", () =>
		Effect.gen(function* () {
			const fakeFetch: typeof fetch = async (input) => {
				throw new TypeError(`connect failed for ${urlOf(input)}`)
			}
			const error = yield* Effect.flip(
				run(fakeFetch, (client) =>
					client.get("https://hooks.example.com/api/webhooks/1/SECRET?sig=SIG"),
				),
			)
			assert.strictEqual(error._tag, "HttpClientError")
			if (error._tag !== "HttpClientError") return
			const message = describeHttpClientError(error)
			assert.strictEqual(message, "connect failed for https://hooks.example.com")
		}),
	)
})
