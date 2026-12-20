import { describe, expect, it } from "vitest"
import { type ChartPoint } from "@maple/widgets/chart/static-chart"

import { chartCard, rankedCard, CHART_CARD_WIDTH } from "./chart-card"
import { CHART_KINDS, chartRequestFromPath, renderChartImage } from "./chart-image"
import { OgRenderer } from "./render"

import { Effect, Layer, Array as Arr } from "effect"
import { FetchHttpClient } from "effect/http"

const at = (i: number): number => Date.UTC(2026, 8, 11, 10, 0) + i * 60_000
const series = (name: string, values: ReadonlyArray<number>) => ({
	name,
	points: Arr.map(values, (v, i) => [at(i), v] as ChartPoint),
})

describe("chartRequestFromPath", () => {
	// A signed id is base64url + "." + signature, so unlike a share OG id it
	// legitimately contains a dot. Only the trailing `.png` is the extension.
	const ID = "eyJhIjoxfQ.s1gn4tur3"

	it("routes each prefix to the operation and cache policy that belong to it", () => {
		const alert = chartRequestFromPath(`/alerts/chart/${ID}.png`)
		expect.soft(alert?.chartId).toBe(ID)
		expect.soft(alert?.kind.apiPath).toBe("/v2/share/alert-chart")
		expect.soft(alert?.kind.cacheControl).toContain("immutable")

		const chat = chartRequestFromPath(`/chat/chart/${ID}.png`)
		expect.soft(chat?.chartId).toBe(ID)
		expect.soft(chat?.kind.apiPath).toBe("/v2/share/chat-chart")
		// A reply's chart can be asked for mid-stream, so it is never immutable.
		expect.soft(chat?.kind.cacheControl).not.toContain("immutable")

		// rejects a malformed escape rather than throwing past the handler
		// A lone `%` is a `URIError`. This runs ahead of the SPA shell, so letting
		// it out would be a 500 on an unauthenticated route.
		expect.soft(chartRequestFromPath("/alerts/chart/%.png")).toBeUndefined()
	})
})

describe("chartCard", () => {
	const alert = {
		kind: "area",
		unit: "percent",
		series: [series("checkout-api error rate", [0.8, 1.2, 3.9])],
		threshold: 2,
		breachSide: "above",
	} as const

	it("draws the threshold on the value scale, so it costs the card no row", () => {
		const { threshold: _threshold, breachSide: _breachSide, ...solo } = alert
		expect
			.soft(chartCard("checkout-api error rate", alert).height)
			.toBe(chartCard("checkout-api error rate", solo).height)

		// grows for a legend, and again when that legend wraps
		const two = chartCard("p95 latency", {
			kind: "line",
			unit: "duration_ms",
			series: [series("a", [1, 2]), series("b", [3, 4])],
		})
		const long = chartCard("p95 latency", {
			kind: "line",
			unit: "duration_ms",
			series: [
				series("checkout-api-production-eu-west-1", [1, 2]),
				series("cart-api-production-us-east-1", [3, 4]),
				series("inventory-worker-staging-ap-southeast-2", [5, 6]),
				series("search-api-production-sa-east-1", [7, 8]),
				series("notifications-dispatcher-production", [9, 10]),
			],
		})

		expect.soft(two.height).toBeGreaterThan(368)
		expect.soft(long.height).toBeGreaterThan(two.height)
	})
})

describe("rankedCard", () => {
	it("is sized to the bars it draws", () => {
		const bar = { name: "TimeoutError", value: 412 }
		const three = rankedCard({ title: "errors", unit: "number", points: [bar, bar, bar] })
		const one = rankedCard({ title: "errors", unit: "number", points: [bar] })

		expect(three.height).toBeGreaterThan(one.height)
		expect(one.width).toBe(CHART_CARD_WIDTH)
	})
})

describe("renderChartImage", () => {
	const chartAt = (answer: () => Promise<Response>) =>
		Effect.runPromise(
			renderChartImage(
				{ baseUrl: "https://api.maple.test", fetch: answer },
				{ kind: CHART_KINDS[0]!, chartId: "eyJ.sig" },
				{ fetch: async () => new Response(null, { status: 404 }) },
			).pipe(Effect.provide(Layer.merge(OgRenderer.layer, FetchHttpClient.layer))),
		)

	it("answers 404 with no body for a refused id, a broken body, an empty chart or a dead API", async () => {
		const responses = await Promise.all([
			chartAt(async () => new Response(null, { status: 404 })),
			chartAt(async () => Response.json({ kind: "nonsense" })),
			chartAt(async () =>
				Response.json({ kind: "ranked", title: "errors", unit: "number", points: [] }),
			),
			chartAt(async () => Promise.reject(new TypeError("network down"))),
		])
		expect(Arr.map(responses, (response) => [response.status, response.body])).toEqual([
			[404, null],
			[404, null],
			[404, null],
			[404, null],
		])
	})
})
