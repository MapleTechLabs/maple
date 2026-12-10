import { Effect, Layer, Option, Tracer, Array as Arr, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { describe, expect, it } from "vitest"
import { API_PROXY_PREFIX, apiProxyPath } from "./api-proxy"
import { handleRequest } from "./handler"
import { OgRenderer } from "./og/render"
import type { WebWorkerEnv } from "./worker-env"
import { CHART_KINDS, chartRequestFromPath } from "./og/chart-image"
import { OG_IMAGE_PREFIX, ogIdFromPath } from "./og/share-links"
import { WORKER_FIRST_PATHS } from "./worker-first"

const recordingTracer = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span: (options) => {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	return { spans, tracer }
}

/** Runs the handler the way the Worker's `fetch` does, optionally under a recording tracer. */
const serve = (request: Request, env: WebWorkerEnv, tracer?: Tracer.Tracer) =>
	Effect.runPromise(
		handleRequest(request, env).pipe(
			Effect.provide(Layer.merge(OgRenderer.layer, FetchHttpClient.layer)),
			tracer === undefined ? (effect) => effect : Effect.provideService(Tracer.Tracer, tracer),
		),
	)

const assets = {
	fetch: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
}

const recordingEnv = () => {
	const forwarded: Array<Request> = []
	const env: WebWorkerEnv = {
		ASSETS: assets,
		MAPLE_API_BASE_URL: "https://api.maple.test",
		API: {
			fetch: async (request) => {
				forwarded.push(request)
				return new Response("from-api", { status: 201 })
			},
		},
	}
	return { env, forwarded }
}

describe("apiProxyPath", () => {
	it("strips the prefix, and only a whole segment of it", () => {
		expect(apiProxyPath("/_api/v2/traces")).toBe("/v2/traces")
		expect(apiProxyPath("/_api")).toBe("/")
		expect(apiProxyPath("/_apikeys")).toBeUndefined()
		expect(apiProxyPath("/api/chat")).toBeUndefined()
	})

	it("leaves the API's reference pages on the API's own origin", () => {
		expect(apiProxyPath("/_api/docs")).toBeUndefined()
		expect(apiProxyPath("/_api/v2/docs/")).toBeUndefined()
		expect(apiProxyPath("/_api/v2/docs-like")).toBe("/v2/docs-like")
		// However the path is spelled, if the API's router would read it as a reference page.
		expect(apiProxyPath("/_api/%64ocs")).toBeUndefined()
		expect(apiProxyPath("/_api/v2/doc%73")).toBeUndefined()
		expect(apiProxyPath("/_api/docs;x")).toBeUndefined()
		expect(apiProxyPath("/_api/v2/traces%2Fdocs")).toBe("/v2/traces%2Fdocs")
	})
})

describe("handleRequest API proxy", () => {
	it("forwards to the API's own URL with method, headers, body and query", async () => {
		const { env, forwarded } = recordingEnv()
		const response = await serve(
			new Request("https://app.maple.test/_api/api/chat/sessions/s1?x=1", {
				method: "POST",
				headers: { authorization: "Bearer t", "cf-connecting-ip": "203.0.113.7" },
				body: "hello",
			}),
			env,
		)
		expect(response.status).toBe(201)
		expect(await response.text()).toBe("from-api")
		const [request] = forwarded
		expect(request?.url).toBe("https://api.maple.test/api/chat/sessions/s1?x=1")
		expect(request?.method).toBe("POST")
		expect(request?.headers.get("authorization")).toBe("Bearer t")
		expect(request?.headers.get("cf-connecting-ip")).toBe("203.0.113.7")
		expect(await request?.text()).toBe("hello")
	})

	it("keeps the page's cookies out of the forwarded request", async () => {
		const { env, forwarded } = recordingEnv()
		await serve(
			new Request("https://app.maple.test/_api/v2/traces", {
				headers: { authorization: "Bearer t", cookie: "__session=s; theme=dark" },
			}),
			env,
		)
		expect(forwarded[0]?.headers.get("cookie")).toBeNull()
		expect(forwarded[0]?.headers.get("authorization")).toBe("Bearer t")
	})

	it("sends the API's host, not the app's, so OAuth callbacks stay on the API", async () => {
		const { env, forwarded } = recordingEnv()
		await serve(
			new Request("https://app.maple.test/_api/v2/integrations/chat_connectors/slack/install", {
				method: "POST",
				headers: { host: "app.maple.test" },
			}),
			env,
		)
		expect(forwarded[0]?.headers.get("host")).toBe("api.maple.test")
	})

	it("never leaves the API's host for a protocol-relative path", async () => {
		const { env, forwarded } = recordingEnv()
		await serve(new Request("https://app.maple.test/_api//evil.test/steal"), env)
		expect(new URL(forwarded[0]?.url ?? "").host).toBe("api.maple.test")
	})

	it("503s without the binding rather than forwarding over the public internet", async () => {
		const response = await serve(new Request("https://app.maple.test/_api/v2/traces"), {
			ASSETS: assets,
			MAPLE_API_BASE_URL: "https://api.maple.test",
		})
		expect(response.status).toBe(503)
	})

	it("503s without an API, instead of serving the SPA shell", async () => {
		const response = await serve(new Request("https://app.maple.test/_api/v2/traces"), {
			ASSETS: assets,
		})
		expect(response.status).toBe(503)
	})

	it("traces the hop: server span from the browser's traceparent, client span the API parents to", async () => {
		const { env, forwarded } = recordingEnv()
		const { spans, tracer } = recordingTracer()
		const browserTraceId = "0af7651916cd43dd8448eb211c80319c"
		await serve(
			new Request("https://app.maple.test/_api/v2/traces", {
				headers: { traceparent: `00-${browserTraceId}-b7ad6b7169203331-01` },
			}),
			env,
			tracer,
		)
		const server = Option.getOrUndefined(Arr.findFirst(spans, (span) => span.kind === "server"))
		const client = Option.getOrUndefined(Arr.findFirst(spans, (span) => span.kind === "client"))
		expect(server?.traceId).toBe(browserTraceId)
		expect(server?.attributes.get("http.response.status_code")).toBe(201)
		expect(client?.attributes.get("peer.service")).toBe("maple-api")
		expect(forwarded[0]?.headers.get("traceparent")).toBe(`00-${browserTraceId}-${client?.spanId}-01`)
	})
})

describe("share page trace", () => {
	it("records a server span named for the route, with the token nowhere on it", async () => {
		const { spans, tracer } = recordingTracer()
		await serve(new Request("https://app.maple.test/share/mshare_secret123"), { ASSETS: assets }, tracer)
		expect(
			Arr.map(spans, (span) => [
				span.name,
				span.kind,
				span.attributes.get("http.response.status_code"),
			]),
		).toEqual([["GET /share/:token", "server", 200]])
		const recorded = Arr.flatMap(spans, (span) => [
			span.name,
			...Arr.fromIterable(span.attributes.values()),
		])
		expect(Arr.filter(recorded, (value) => Str.includes("mshare_secret123")(String(value)))).toEqual([])
	})

	it("leaves an app route untraced: the assets layer serves it, not the Worker", async () => {
		const { spans, tracer } = recordingTracer()
		await serve(new Request("https://app.maple.test/traces"), { ASSETS: assets }, tracer)
		expect(spans).toEqual([])
	})
})

describe("document security headers", () => {
	const REPORT_ONLY_SCRIPT_SRC =
		"script-src 'self' 'unsafe-inline' https://clerk.maple.dev https://*.clerk.accounts.dev https://challenges.cloudflare.com https://*.protect.clerk.com"

	const headersFor = async (path: string) => {
		const response = await serve(new Request(`https://app.maple.test${path}`), { ASSETS: assets })
		return {
			csp: response.headers.get("content-security-policy"),
			cspReportOnly: response.headers.get("content-security-policy-report-only"),
			frame: response.headers.get("x-frame-options"),
			referrer: response.headers.get("referrer-policy"),
			sniff: response.headers.get("x-content-type-options"),
		}
	}

	it("app documents refuse framing, plugins and base retargeting, and send only the origin cross-site", async () => {
		expect(await headersFor("/traces")).toEqual({
			csp: "object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
			cspReportOnly: REPORT_ONLY_SCRIPT_SRC,
			frame: "DENY",
			referrer: "strict-origin-when-cross-origin",
			sniff: "nosniff",
		})
	})

	it("a share document built from the app shell drops the shell's frame ban", async () => {
		// The assets layer attaches the app set to the shell it serves at "/".
		const shell = {
			fetch: async () =>
				new Response("<html></html>", {
					headers: { "content-type": "text/html", "x-frame-options": "DENY" },
				}),
		}
		const response = await serve(new Request("https://app.maple.test/share/tok"), {
			ASSETS: shell,
		})
		expect(response.headers.get("x-frame-options")).toBeNull()
	})

	it("share documents stay frameable and keep no-referrer", async () => {
		expect(await headersFor("/share/tok")).toEqual({
			csp: "object-src 'none'; base-uri 'self'",
			cspReportOnly: REPORT_ONLY_SCRIPT_SRC,
			frame: null,
			referrer: "no-referrer",
			sniff: "nosniff",
		})
	})
})

describe("image paths", () => {
	it("answers an image path whose id will not parse with a 404, not the app shell", async () => {
		const { env } = recordingEnv()
		const statuses = await Promise.all(
			Arr.map(
				["/share/og/%.png", "/alerts/chart/%E0%A4%A.png", "/chat/chart/a/b.png"],
				async (path) => {
					const response = await serve(new Request(`https://app.maple.test${path}`), env)
					return [path, response.status, response.headers.get("content-type")]
				},
			),
		)
		expect(statuses).toEqual([
			["/share/og/%.png", 404, null],
			["/alerts/chart/%E0%A4%A.png", 404, null],
			["/chat/chart/a/b.png", 404, null],
		])
	})
})

describe("WORKER_FIRST_PATHS", () => {
	// Cloudflare's `run_worker_first` globs: `*` spans any characters, `/` included.
	const routedToWorker = (pathname: string) =>
		Arr.some(WORKER_FIRST_PATHS, (pattern) =>
			new RegExp(
				`^${Str.replace(/\*/g, ".*")(Str.replace(/[.+?^${}()|[\]\\]/g, "\\$&")(pattern))}$`,
			).test(pathname),
		)

	it("reaches the Worker for every path the handler answers itself", () => {
		// Built from the routes' own prefixes, so a new image route is checked without editing this.
		const paths = [
			API_PROXY_PREFIX,
			`${API_PROXY_PREFIX}/v2/traces`,
			`${OG_IMAGE_PREFIX}abc123.png`,
			...Arr.map(CHART_KINDS, (kind) => `${kind.pathPrefix}eyJ.sig.png`),
		]
		const handledByWorker = (path: string) =>
			apiProxyPath(path) !== undefined ||
			ogIdFromPath(path) !== undefined ||
			chartRequestFromPath(path) !== undefined
		expect(Arr.filter(paths, (path) => !handledByWorker(path))).toEqual([])
		expect(Arr.filter(paths, (path) => !routedToWorker(path))).toEqual([])
	})

	it("reaches the Worker for a share page, whose preview tags only it can inline", () => {
		expect(routedToWorker("/share/tok_123")).toBe(true)
	})

	it("leaves app routes and hashed assets to the assets layer", () => {
		expect(
			Arr.filter(
				["/", "/alerts", "/alerts/chart", "/share", "/assets/index-abc.js", "/chat"],
				routedToWorker,
			),
		).toEqual([])
	})
})
