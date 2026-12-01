import { describe, expect, it } from "vitest"
import { PLOT_HEIGHT, PLOT_PAD, PLOT_WIDTH, type ChartPoint } from "@maple/widgets/chart/static-chart"
import type { Node } from "@takumi-rs/helpers"
import { chartCard, rankedCard, CHART_CARD_WIDTH, legendRows, xAxisRow, yAxisGutter } from "./chart-card"
import { CHART_KINDS, chartRequestFromPath, renderChartImage } from "./chart-image"
import { OgRenderer } from "./render"
import { ogIdFromPath } from "./share-links"
import { Effect, Layer, Array as Arr, String as Str } from "effect"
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
		expect(alert?.chartId).toBe(ID)
		expect(alert?.kind.apiPath).toBe("/v2/share/alert-chart")
		expect(alert?.kind.cacheControl).toContain("immutable")

		const chat = chartRequestFromPath(`/chat/chart/${ID}.png`)
		expect(chat?.chartId).toBe(ID)
		expect(chat?.kind.apiPath).toBe("/v2/share/chat-chart")
		// A reply's chart can be asked for mid-stream, so it is never immutable.
		expect(chat?.kind.cacheControl).not.toContain("immutable")
	})

	it("ignores the SPA's own routes under the same prefixes", () => {
		for (const path of ["/alerts", "/alerts/rule_1", "/alerts/chart/", "/chat", "/chat/tab-8f21"]) {
			expect(chartRequestFromPath(path)).toBeUndefined()
		}
	})

	it("rejects an id carrying path structure", () => {
		expect(chartRequestFromPath(`/alerts/chart/../${ID}.png`)).toBeUndefined()
		expect(chartRequestFromPath("/chat/chart/a/b.png")).toBeUndefined()
	})

	it("rejects a malformed escape rather than throwing past the handler", () => {
		// A lone `%` is a `URIError`. This runs ahead of the SPA shell, so letting
		// it out would be a 500 on an unauthenticated route.
		expect(chartRequestFromPath("/alerts/chart/%.png")).toBeUndefined()
	})

	it("requires the .png extension", () => {
		expect(chartRequestFromPath(`/alerts/chart/${ID}`)).toBeUndefined()
		expect(chartRequestFromPath(`/chat/chart/${ID}.jpg`)).toBeUndefined()
	})

	it("does not collide with the share image path", () => {
		expect(chartRequestFromPath("/share/og/abc.png")).toBeUndefined()
		expect(ogIdFromPath(`/alerts/chart/${ID}.png`)).toBeUndefined()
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

	it("is wide enough for the plot and tall enough for its rows", () => {
		const card = chartCard("checkout-api error rate", alert)
		expect(card.width).toBe(CHART_CARD_WIDTH)
		expect(card.height).toBeGreaterThan(PLOT_HEIGHT)
	})

	it("draws the threshold on the value scale, so it costs the card no row", () => {
		const { threshold: _threshold, breachSide: _breachSide, ...solo } = alert
		expect(chartCard("checkout-api error rate", alert).height).toBe(
			chartCard("checkout-api error rate", solo).height,
		)
	})

	it("grows for a legend, and again when that legend wraps", () => {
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

		expect(two.height).toBeGreaterThan(368)
		expect(long.height).toBeGreaterThan(two.height)
	})
})

/**
 * The widget reports where a label belongs as a fraction of the plot box; this
 * module turns that into a pixel inside the rasterised image. The two have to
 * agree, and nothing else checks that they do — a label that is off by the
 * plot's own 12px inset points at the wrong grid line and still looks like an
 * axis.
 */
describe("axis placement", () => {
	// `container()` returns a plain object, so the tree is readable as data: each
	// child is a positioned box wrapping one text node.
	interface Placed {
		readonly style: { top?: number; left?: number; right?: number }
		readonly text: string
		readonly color?: string | undefined
	}
	const placed = (node: Node): ReadonlyArray<Placed> =>
		Arr.map((node as { children?: ReadonlyArray<Record<string, unknown>> }).children ?? [], (child) => {
			const inner = (child.children as ReadonlyArray<Record<string, unknown>>)[0] ?? {}
			return {
				style: child.style ?? {},
				text: typeof inner.text === "string" ? inner.text : "",
				color: (inner.style as { color?: string } | undefined)?.color,
			}
		})
	const boxes = (node: Node): ReadonlyArray<Placed["style"]> => Arr.map(placed(node), (one) => one.style)

	const PLOT_BOX = PLOT_HEIGHT - PLOT_PAD * 2

	it("puts a value label's centre on the plot fraction it was given", () => {
		const tops = Arr.map(boxes(yAxisGutter([{ text: "4%", yFraction: 0.25 }], null)), (box) => box.top)
		// Centre of a 15px row on the line, not its top corner.
		expect(tops[0]).toBeCloseTo(PLOT_PAD + 0.25 * PLOT_BOX - 7.5, 5)
	})

	it("anchors value labels by their right edge, so a long one is not clipped", () => {
		const [box] = boxes(yAxisGutter([{ text: "0.000001 ms", yFraction: 0 }], null))
		expect(box?.right).toBe(0)
		expect(box?.left).toBeUndefined()
	})

	it("draws the threshold on the scale and yields the tick it would sit on", () => {
		const limit = { text: "2%", yFraction: 0.5 }
		// Two pixels from the rule, which is inside one row of type.
		const crowded = { text: "2.1%", yFraction: 0.5 + 2 / PLOT_BOX }
		const ticks = [{ text: "4%", yFraction: 0 }, crowded, { text: "0%", yFraction: 1 }]

		const withLimit = placed(yAxisGutter(ticks, limit))
		expect(Arr.map(withLimit, (one) => one.text)).toEqual(["4%", "0%", "2%"])
		// The limit reads in the rule's colour; the scale around it does not.
		expect(withLimit.at(-1)?.color).not.toBe(withLimit[0]?.color)

		// Without a limit the crowded tick has nothing to yield to and stays.
		expect(Arr.map(placed(yAxisGutter(ticks, null)), (one) => one.text)).toContain("2.1%")
	})

	it("centres a time label on its tick and keeps the ends on the image", () => {
		const [start, middle, end] = boxes(
			xAxisRow([
				{ text: "10:00", xFraction: 0 },
				{ text: "10:11", xFraction: 0.5 },
				{ text: "10:35 UTC", xFraction: 1 },
			]),
		)
		// Centred would put the first label at 12 - 18 = -6 and the last past the
		// right edge; both are held on the image instead.
		expect(start?.left).toBe(0)
		expect(middle?.left).toBeCloseTo(PLOT_PAD + 0.5 * (PLOT_WIDTH - PLOT_PAD * 2) - (5 * 7.3) / 2, 5)
		expect(end?.left).toBeCloseTo(PLOT_WIDTH - 9 * 7.3, 5)
	})
})

describe("legendRows", () => {
	const entry = (length: number) => ({ color: "#4a9eff", text: Str.repeat(length)("x") })

	it("keeps a legend that fits on one row", () => {
		expect(legendRows([entry(12), entry(12), entry(12)])).toBe(1)
	})

	it("wraps once the entries stop fitting", () => {
		expect(legendRows([entry(44), entry(44), entry(44)])).toBeGreaterThan(1)
	})

	it("counts one row for a legend with nothing in it", () => {
		expect(legendRows([])).toBe(1)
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
