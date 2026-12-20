import { describe, expect, it } from "vitest"

import { getHttpInfo, HTTP_METHOD_COLORS, HTTP_METHOD_HEX } from "../http"
import { Record as Rec, String as Str } from "effect"

describe("HTTP method colors", () => {
	it("gives every method in the hex source of truth its own method token class", () => {
		// HTTP_METHOD_COLORS stays literal so Tailwind's JIT scanner sees the
		// class names; this test is what stops the two maps from drifting.
		expect(Rec.keys(HTTP_METHOD_COLORS).sort()).toEqual(Rec.keys(HTTP_METHOD_HEX).sort())
		for (const [method, hex] of Rec.toEntries(HTTP_METHOD_HEX)) {
			expect(HTTP_METHOD_COLORS[method], `${method} ${hex}`).toBe(`bg-http-${Str.toLowerCase(method)}`)
		}
	})
})

describe("getHttpInfo", () => {
	it("parses http.client span name with full URL tail", () => {
		expect(getHttpInfo({ spanName: "http.client GET https://api.tinybird.co/v1/spans" })).toEqual({
			method: "GET",
			route: "api.tinybird.co/v1/spans",
			statusCode: null,
			isError: false,
			kind: "client",
			isPathRedacted: false,
		})
	})

	// Both warehouses store the short spelling (`Client`, `Server`, `Internal`);
	// matching only `SPAN_KIND_*` let a rewritten client span fall through to the
	// name heuristic, which called it a server and dropped the host.
	it("reads the stored kind as a client span and keeps host+path", () => {
		for (const spanKind of ["Client", "CLIENT", "SPAN_KIND_CLIENT"] as const) {
			expect
				.soft(
					getHttpInfo({
						spanName: "GET /v0/sql",
						spanKind,
						spanAttributes: {
							"http.request.method": "GET",
							"server.address": "api.tinybird.co",
							"url.path": "/v0/sql",
						},
					}),
					String(spanKind),
				)
				.toMatchObject({ kind: "client", route: "api.tinybird.co/v0/sql" })
		}
	})

	it.each(["Server", "SPAN_KIND_SERVER"])("reads the stored %s kind as a server span", (spanKind) => {
		expect(
			getHttpInfo({
				spanName: "http.client GET",
				spanKind,
				spanAttributes: {
					"http.request.method": "GET",
					"server.address": "api.tinybird.co",
					"url.path": "/v1/spans",
				},
			}),
		).toMatchObject({ kind: "server", route: "/v1/spans" })
	})

	it("names a client route by url.template when the sender sends one", () => {
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Client",
					spanAttributes: {
						"http.request.method": "GET",
						"url.full": "https://api.github.com/[REDACTED]",
						"url.template": "/search/issues",
					},
				}),
			)
			.toMatchObject({ route: "api.github.com/search/issues", isPathRedacted: false })

		// shows the host alone and says so when the sender hid the path
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Client",
					spanAttributes: {
						"http.request.method": "GET",
						"url.full": "https://api.github.com/[REDACTED]?q=[REDACTED]",
					},
				}),
			)
			.toMatchObject({ route: "api.github.com", isPathRedacted: true })
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Client",
					spanAttributes: {
						"http.request.method": "GET",
						"url.full": "https://api.github.com",
						"maple.redacted.keys": '["url.path","url.query"]',
					},
				}),
			)
			.toMatchObject({ route: "api.github.com", isPathRedacted: true })

		// prefers url.template to the URL's own path on a client span with nothing hidden
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Client",
					spanAttributes: {
						"http.request.method": "GET",
						"url.full": "https://shop.example/orders/42",
						"url.template": "/orders/{id}",
					},
				}),
			)
			.toMatchObject({ route: "shop.example/orders/{id}", isPathRedacted: false })

		// keeps the visible parts of a partly hidden path
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Client",
					spanAttributes: {
						"http.request.method": "GET",
						"url.full": "https://api.x.com/users/[REDACTED]/repos",
					},
				}),
			)
			.toMatchObject({ route: "api.x.com/users/{redacted}/repos", isPathRedacted: false })

		// ignores a route attribute the sender hid whole
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Client",
					spanAttributes: {
						"http.request.method": "GET",
						"url.full": "https://api.x.com/[REDACTED]",
						"url.template": "[REDACTED]",
					},
				}),
			)
			.toMatchObject({ route: "api.x.com", isPathRedacted: true })

		// says a server span's path is redacted even when it sends a url.template, which only client routes read
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Server",
					spanAttributes: {
						"http.request.method": "GET",
						"url.path": "/[REDACTED]",
						"url.template": "/orders/{id}",
					},
				}),
			)
			.toMatchObject({ isPathRedacted: true, route: "/" })
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Server",
					spanAttributes: {
						"http.request.method": "GET",
						"server.address": "api.example.com",
						"url.path": "/[REDACTED]",
					},
				}),
			)
			.toMatchObject({ isPathRedacted: true, route: "api.example.com" })
		// A client span with no host and a wholly hidden target reads as the root, query and all hidden.
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Client",
					spanAttributes: { "http.request.method": "GET", "http.target": "/[REDACTED]?q=1" },
				}),
			)
			.toMatchObject({ isPathRedacted: true, route: "/" })
		// With url.full, a server span takes the full-URL route, so its host still names it.
		expect
			.soft(
				getHttpInfo({
					spanName: "GET",
					spanKind: "Server",
					spanAttributes: {
						"http.request.method": "GET",
						"url.full": "https://api.example.com/[REDACTED]",
					},
				}),
			)
			.toMatchObject({ isPathRedacted: true, route: "api.example.com" })
	})
})
