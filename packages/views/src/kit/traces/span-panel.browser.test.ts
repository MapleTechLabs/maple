import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, Option, Schema, String as Str } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { FIXTURE_START, spanIdOf, spanNode } from "../../fixtures/trace-fixture"
import { type LogEntry, type SpanProfile, TraceSource } from "../../traces/trace-source"
import { SpanPanel, SpanPanelEvents } from "./SpanPanel"
import { SpanQueriesLayer } from "./SpanQueries"

// SpanPanel in Chromium on the real browser host: Logs and Profile queries do not fire while the
// Details tab is active; opening each tab triggers only its own query, the Logs count badge
// persists when switching back to Details, and clicking a log row emits RequestedLog.

const SPAN = spanNode("api", 1, [spanNode("child", 2)], {
	spanName: "GET /orders",
	serviceName: "api",
	parentSpanId: spanIdOf("root"),
	spanAttributes: { "http.route": "/orders" },
	resourceAttributes: { "service.name": "api" },
	durationMs: 40,
})

const LOGS: ReadonlyArray<LogEntry> = [
	{ key: "0:log-1", timestamp: FIXTURE_START, severityText: "ERROR", body: "payment gateway timeout" },
	{ key: "1:log-2", timestamp: FIXTURE_START, severityText: "INFO", body: "retrying payment request" },
]

const PROFILE: SpanProfile = {
	sampleType: "cpu",
	sampleUnit: "nanoseconds",
	totalValue: 50_000_000,
	stacks: [{ frames: ["main", "charge"], files: ["/a.ts", "/a.ts"], lines: [1, 2], value: 50_000_000 }],
}

const HostMessage = UiSchema.TaggedEnum({
	RequestedLog: { key: Schema.String },
})

const Host = Html.component({
	name: "SpanPanelHost",
	model: Schema.Struct({ openedLogKey: Schema.NullOr(Schema.String) }),
	message: HostMessage,
}).make({
	init: () => ({ openedLogKey: null }),
	update: {
		RequestedLog: ($, { key }) => $.evolve({ openedLogKey: key }),
	},
	view: (h, model) =>
		h.div.attr("id", "frame").children(
			h.p.attr("id", "opened-log").children(model.openedLogKey ?? ""),
			SpanPanel(h, {
				key: SPAN.spanId,
				props: {
					span: SPAN,
					traceStartTime: FIXTURE_START,
					totalDurationMs: 120,
					timeZone: "UTC",
					canFilterAttributes: true,
					hasInfrastructureTab: false,
				},
				onEmit: (event) =>
					SpanPanelEvents.match(event, {
						RequestedClose: () => undefined,
						RequestedSpan: () => undefined,
						RequestedLog: ({ key }) => HostMessage.RequestedLog({ key }),
						RequestedLinkedSpan: () => undefined,
						RequestedAttributeFilter: () => undefined,
					}),
				slots: { infrastructure: h.text("") },
			}),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

const start = () => {
	const counts = { detail: 0, logs: 0, linkedFrom: 0, profile: 0 }
	const sourceLayer = Layer.succeed(TraceSource, {
		spanDetail: () =>
			Effect.sync(() => {
				counts.detail += 1
				return Option.some({
					spanAttributes: { "http.route": "/orders", "db.system": "postgresql" },
					resourceAttributes: { "service.name": "api" },
					events: [],
				})
			}),
		spanLogs: () =>
			Effect.sync(() => {
				counts.logs += 1
				return LOGS
			}),
		spanLinkedFrom: () =>
			Effect.sync(() => {
				counts.linkedFrom += 1
				return { spans: [], truncated: false }
			}),
		spanProfile: () =>
			Effect.sync(() => {
				counts.profile += 1
				return Option.some(PROFILE)
			}),
	})
	const root = document.createElement("div")
	document.body.append(root)
	const layer = BrowserHost.mount(Host, {}, root, { head: false }).pipe(
		Layer.provide(SpanQueriesLayer.pipe(Layer.provide(sourceLayer))),
	)
	launched.push(Effect.runFork(Layer.launch(layer)))
	return counts
}

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
})

const tabNamed = (name: string) =>
	Arr.findFirst(Arr.fromIterable(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')), (tab) =>
		Str.includes(name)(tab.textContent ?? ""),
	)

describe("span panel in the browser", () => {
	test("gates Logs and Profile queries on active tab, preserves Logs badge, and emits RequestedLog on click", async () => {
		const counts = start()
		await vi.waitFor(() => expect(document.body.textContent).toContain("db.system"))
		// Both reads start with the panel, each on its own fiber: the detail can paint before the other runs.
		await vi.waitFor(() => expect(counts.linkedFrom).toBe(1))
		expect(counts.detail).toBe(1)
		expect(counts.logs).toBe(0)
		expect(counts.profile).toBe(0)

		const logsTab = tabNamed("Logs")
		if (logsTab._tag === "None") throw new Error("missing Logs tab")
		logsTab.value.click()

		await vi.waitFor(() => expect(document.body.textContent).toContain("payment gateway timeout"))
		expect(counts.logs).toBe(1)
		expect(counts.profile).toBe(0)
		expect(logsTab.value.textContent).toContain("2")

		// Clicking a log row emits RequestedLog up to the host.
		const logRow = Arr.findFirst(
			Arr.fromIterable(document.querySelectorAll<HTMLButtonElement>("button")),
			(button) => Str.includes("payment gateway timeout")(button.textContent ?? ""),
		)
		if (logRow._tag === "None") throw new Error("missing log row button")
		logRow.value.click()
		await vi.waitFor(() => expect(document.getElementById("opened-log")?.textContent).toBe("0:log-1"))

		// Returning to Details keeps the Logs count badge without firing Profile.
		const detailsTab = tabNamed("Details")
		if (detailsTab._tag === "None") throw new Error("missing Details tab")
		detailsTab.value.click()
		await vi.waitFor(() => expect(document.body.textContent).toContain("db.system"))
		expect(
			tabNamed("Logs").pipe(
				Option.map((tab) => tab.textContent ?? ""),
				Option.getOrElse(() => ""),
			),
		).toContain("2")
		expect(counts.profile).toBe(0)

		// Opening the Profile tab fires SpanProfileQuery and renders Top functions.
		const profileTab = tabNamed("Profile")
		if (profileTab._tag === "None") throw new Error("missing Profile tab")
		profileTab.value.click()
		await vi.waitFor(() =>
			expect(document.querySelector('table[aria-label="Top functions"]')).not.toBeNull(),
		)
		expect(counts.profile).toBe(1)
	})
})
