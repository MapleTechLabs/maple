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
	it("reads the new-semconv status when the projected map carries a blank old key", () => {
		// The trace list projects a fixed key set, so absent keys arrive as "".
		const info = getHttpInfo({
			spanName: "POST /api/checkout",
			spanKind: "Server",
			spanAttributes: {
				"http.method": "",
				"http.request.method": "POST",
				"http.route": "/api/checkout",
				"http.status_code": "",
				"http.response.status_code": "500",
			},
		})
		expect(info?.statusCode).toBe(500)
		expect(info?.isError).toBe(true)
	})

	it("detects HTTP from standard attrs", () => {
		expect(
			getHttpInfo({
				spanName: "ignored",
				spanAttributes: {
					"http.method": "POST",
					"http.route": "/checkout",
					"http.status_code": "201",
				},
			}),
		).toEqual({
			method: "POST",
			route: "/checkout",
			statusCode: 201,
			isError: false,
			kind: "server",
			isPathRedacted: false,
		})
	})

	it("detects HTTP from semantic convention attrs", () => {
		expect(
			getHttpInfo({
				spanName: "ignored",
				spanAttributes: {
					"http.request.method": "PATCH",
					"url.path": "/users/123",
					"http.response.status_code": "503",
				},
			}),
		).toEqual({
			method: "PATCH",
			route: "/users/123",
			statusCode: 503,
			isError: true,
			kind: "server",
			isPathRedacted: false,
		})
	})

	it("detects HTTP from name-only overview values", () => {
		expect(getHttpInfo({ spanName: "GET /checkout" })).toEqual({
			method: "GET",
			route: "/checkout",
			statusCode: null,
			isError: false,
			kind: "server",
			isPathRedacted: false,
		})
	})

	it("detects HTTP from http.server span names", () => {
		expect(getHttpInfo({ spanName: "http.server GET /checkout" })).toEqual({
			method: "GET",
			route: "/checkout",
			statusCode: null,
			isError: false,
			kind: "server",
			isPathRedacted: false,
		})
	})

	it("returns null for non-http spans", () => {
		expect(getHttpInfo({ spanName: "CheckoutService.createOrder" })).toBeNull()
	})

	it("prefers attrs when name and attrs disagree", () => {
		expect(
			getHttpInfo({
				spanName: "GET /checkout",
				spanAttributes: {
					"http.method": "DELETE",
					"http.route": "/orders/:id",
					"http.status_code": "404",
				},
			}),
		).toEqual({
			method: "DELETE",
			route: "/orders/:id",
			statusCode: 404,
			isError: false,
			kind: "server",
			isPathRedacted: false,
		})
	})

	it("extracts host+path from url.full for client spans", () => {
		expect(
			getHttpInfo({
				spanName: "http.client GET",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://api.tinybird.co/v1/spans?x=1",
					"http.response.status_code": "200",
				},
			}),
		).toEqual({
			method: "GET",
			route: "api.tinybird.co/v1/spans",
			statusCode: 200,
			isError: false,
			kind: "client",
			isPathRedacted: false,
		})
	})

	it("extracts host+path from legacy http.url for client spans", () => {
		expect(
			getHttpInfo({
				spanName: "http.client POST",
				spanAttributes: {
					"http.method": "POST",
					"http.url": "https://api.example.com/users/123",
				},
			}),
		).toEqual({
			method: "POST",
			route: "api.example.com/users/123",
			statusCode: null,
			isError: false,
			kind: "client",
			isPathRedacted: false,
		})
	})

	it("composes host+path from server.address and url.path", () => {
		expect(
			getHttpInfo({
				spanName: "http.client GET",
				spanAttributes: {
					"http.request.method": "GET",
					"server.address": "api.tinybird.co",
					"url.path": "/v0/sql",
				},
			}),
		).toEqual({
			method: "GET",
			route: "api.tinybird.co/v0/sql",
			statusCode: null,
			isError: false,
			kind: "client",
			isPathRedacted: false,
		})
	})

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

	it("prefers url.full over a scheme-tainted server.address", () => {
		expect(
			getHttpInfo({
				spanName: "http.client GET",
				spanAttributes: {
					"http.request.method": "GET",
					"server.address": "http://prd-artifacts-api",
					"url.path": "/config-api/read",
					"url.full": "http://prd-artifacts-api/config-api/read",
				},
			}),
		).toEqual({
			method: "GET",
			route: "prd-artifacts-api/config-api/read",
			statusCode: null,
			isError: false,
			kind: "client",
			isPathRedacted: false,
		})
	})

	it("strips a scheme prefix from server.address when url.full is absent", () => {
		expect(
			getHttpInfo({
				spanName: "http.client GET",
				spanAttributes: {
					"http.request.method": "GET",
					"server.address": "http://prd-artifacts-api",
					"url.path": "/config-api/read",
				},
			}),
		).toEqual({
			method: "GET",
			route: "prd-artifacts-api/config-api/read",
			statusCode: null,
			isError: false,
			kind: "client",
			isPathRedacted: false,
		})
	})

	it("server spans keep path-only when only http.route is set", () => {
		expect(
			getHttpInfo({
				spanName: "http.server GET",
				spanAttributes: {
					"http.method": "GET",
					"http.route": "/v1/spans",
					"server.address": "api.tinybird.co",
				},
			}),
		).toEqual({
			method: "GET",
			route: "/v1/spans",
			statusCode: null,
			isError: false,
			kind: "server",
			isPathRedacted: false,
		})
	})

	// Regression: the span-hierarchy query rewrites a client span named "GET" into
	// "GET /v0/sql", so the "http.client " prefix is gone and there's no url.full.
	// The name heuristic alone would misclassify it as a server span and emit
	// path-only — dropping the host. A real SPAN_KIND_CLIENT must override that and
	// reconstruct host+path so the detail view matches the list.
	it("uses SPAN_KIND_CLIENT to reconstruct host+path despite a rewritten name", () => {
		expect(
			getHttpInfo({
				spanName: "GET /v0/sql",
				spanKind: "SPAN_KIND_CLIENT",
				spanAttributes: {
					"http.request.method": "GET",
					"server.address": "api.tinybird.co",
					"url.path": "/v0/sql",
				},
			}),
		).toEqual({
			method: "GET",
			route: "api.tinybird.co/v0/sql",
			statusCode: null,
			isError: false,
			kind: "client",
			isPathRedacted: false,
		})
	})

	it("treats an empty-string method attr as absent (no blank method badge)", () => {
		// Some emitters send http.request.method: "" alongside a route. Without guarding,
		// Option.fromNullishOr("") returns Some("") and renders an empty method badge.
		expect(
			getHttpInfo({
				spanName: "/subscriptions-api/public/v1/redeem",
				spanKind: "SPAN_KIND_SERVER",
				spanAttributes: {
					"http.request.method": "",
					"http.route": "/subscriptions-api/public/v1/redeem",
				},
			}),
		).toBeNull()
	})

	it("falls back to a non-empty method source when the first attr is blank", () => {
		expect(
			getHttpInfo({
				spanName: "ignored",
				spanAttributes: {
					"http.method": "",
					"http.request.method": "POST",
					"http.route": "/checkout",
				},
			}),
		).toEqual({
			method: "POST",
			route: "/checkout",
			statusCode: null,
			isError: false,
			kind: "server",
			isPathRedacted: false,
		})
	})

	it("uses SPAN_KIND_SERVER to keep path-only even when host attrs are present", () => {
		expect(
			getHttpInfo({
				spanName: "GET /v1/spans",
				spanKind: "SPAN_KIND_SERVER",
				spanAttributes: {
					"http.request.method": "GET",
					"server.address": "api.tinybird.co",
					"url.path": "/v1/spans",
				},
			}),
		).toEqual({
			method: "GET",
			route: "/v1/spans",
			statusCode: null,
			isError: false,
			kind: "server",
			isPathRedacted: false,
		})
	})

	// Both warehouses store the short spelling (`Client`, `Server`, `Internal`);
	// matching only `SPAN_KIND_*` let a rewritten client span fall through to the
	// name heuristic, which called it a server and dropped the host.
	it.each(["Client", "CLIENT", "SPAN_KIND_CLIENT"])(
		"reads the stored %s kind as a client span and keeps host+path",
		(spanKind) => {
			expect(
				getHttpInfo({
					spanName: "GET /v0/sql",
					spanKind,
					spanAttributes: {
						"http.request.method": "GET",
						"server.address": "api.tinybird.co",
						"url.path": "/v0/sql",
					},
				}),
			).toMatchObject({ kind: "client", route: "api.tinybird.co/v0/sql" })
		},
	)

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

	it("falls back to the span name for a non-HTTP stored kind", () => {
		expect(
			getHttpInfo({
				spanName: "http.client GET",
				spanKind: "Internal",
				spanAttributes: { "url.path": "/x" },
			}),
		).toMatchObject({ kind: "client" })
	})

	it("names a client route by url.template when the sender sends one", () => {
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Client",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://api.github.com/[REDACTED]",
					"url.template": "/search/issues",
				},
			}),
		).toMatchObject({ route: "api.github.com/search/issues", isPathRedacted: false })
	})

	it("shows the host alone and says so when the sender hid the path", () => {
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Client",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://api.github.com/[REDACTED]?q=[REDACTED]",
				},
			}),
		).toMatchObject({ route: "api.github.com", isPathRedacted: true })
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Client",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://api.github.com",
					"maple.redacted.keys": '["url.path","url.query"]',
				},
			}),
		).toMatchObject({ route: "api.github.com", isPathRedacted: true })
	})

	it("prefers url.template to the URL's own path on a client span with nothing hidden", () => {
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Client",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://shop.example/orders/42",
					"url.template": "/orders/{id}",
				},
			}),
		).toMatchObject({ route: "shop.example/orders/{id}", isPathRedacted: false })
	})

	it("keeps the visible parts of a partly hidden path", () => {
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Client",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://api.x.com/users/[REDACTED]/repos",
				},
			}),
		).toMatchObject({ route: "api.x.com/users/{redacted}/repos", isPathRedacted: false })
	})

	it("ignores a route attribute the sender hid whole", () => {
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Client",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://api.x.com/[REDACTED]",
					"url.template": "[REDACTED]",
				},
			}),
		).toMatchObject({ route: "api.x.com", isPathRedacted: true })
	})

	it("says a server span's path is redacted even when it sends a url.template, which only client routes read", () => {
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Server",
				spanAttributes: {
					"http.request.method": "GET",
					"url.path": "/[REDACTED]",
					"url.template": "/orders/{id}",
				},
			}),
		).toMatchObject({ isPathRedacted: true, route: "/" })
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Server",
				spanAttributes: {
					"http.request.method": "GET",
					"server.address": "api.example.com",
					"url.path": "/[REDACTED]",
				},
			}),
		).toMatchObject({ isPathRedacted: true, route: "api.example.com" })
		// A client span with no host and a wholly hidden target reads as the root, query and all hidden.
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Client",
				spanAttributes: { "http.request.method": "GET", "http.target": "/[REDACTED]?q=1" },
			}),
		).toMatchObject({ isPathRedacted: true, route: "/" })
		// With url.full, a server span takes the full-URL route, so its host still names it.
		expect(
			getHttpInfo({
				spanName: "GET",
				spanKind: "Server",
				spanAttributes: {
					"http.request.method": "GET",
					"url.full": "https://api.example.com/[REDACTED]",
				},
			}),
		).toMatchObject({ isPathRedacted: true, route: "api.example.com" })
	})
})
