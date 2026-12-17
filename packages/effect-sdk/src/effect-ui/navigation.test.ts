import { describe, expect, it, vi } from "@effect/vitest"
import { Array as Arr, Context, Effect, Exit, Option, String as Str } from "effect"
import { makeSpanBuffer } from "../shared/flushable-tracer.js"
import { nowNanos } from "../shared/time.js"
import { markCommandSpan, markSpanWorking, releaseSpan, makeNavigations } from "./navigation.js"

const setup = (
	isHidden: () => boolean = () => false,
	isNameExportable: (name: string) => boolean = () => true,
) => {
	const buffer = makeSpanBuffer()
	const navigations = makeNavigations({ isHidden, isNameExportable })
	const tracer = Effect.runSync(
		Effect.map(Effect.provide(Effect.tracer, buffer.tracerLayer), navigations.wrap),
	)
	const start = (name: string) =>
		tracer.span({
			name,
			parent: Option.none(),
			annotations: Context.empty(),
			links: [],
			startTime: nowNanos(),
			kind: "internal",
			// What Effect UI passes for every Command and query span.
			root: true,
			sampled: true,
		})
	return { buffer, navigations, start }
}

const pageload = { kind: "pageload", route: "Services", path: "/services", startTime: 0n } as const

describe("Effect UI navigation spans", () => {
	it("a page load parents the Commands it starts and ends once they went quiet", () => {
		vi.useFakeTimers()
		const { buffer, navigations, start } = setup()
		navigations.start({ ...pageload, attributes: { "maple.pageload.init_ms": 120 } })
		const command = start("LoadServices")
		command.end(nowNanos(), Exit.void)
		vi.advanceTimersByTime(200)
		const spans = buffer.drain()
		const parent = Arr.findFirst(spans, (span) => span.name === "pageload Services")
		const child = Arr.findFirst(spans, (span) => span.name === "LoadServices")
		expect(Option.isSome(parent)).toBe(true)
		expect(Option.map(child, (span) => span.parentSpanId)).toEqual(
			Option.map(parent, (span) => span.spanId),
		)
		const keys = Option.getOrElse(
			Option.map(parent, (span) => Arr.map(span.attributes, (kv) => kv.key)),
			() => [],
		)
		expect(keys).toContain("url.path")
		expect(keys).toContain("maple.pageload.init_ms")
		expect(navigations.pageloadLink()?.spanId).toBe(
			Option.getOrUndefined(Option.map(parent, (span) => span.spanId)),
		)
		vi.useRealTimers()
	})

	it("a Command dropped as UI work still lets its navigation end", () => {
		vi.useFakeTimers()
		const { buffer, navigations, start } = setup()
		navigations.start({ ...pageload, kind: "navigate" })
		releaseSpan(start("FocusSearch"))
		vi.advanceTimersByTime(200)
		expect(Arr.map(buffer.drain(), (span) => span.name)).toContain("navigate Services")
		vi.useRealTimers()
	})

	it("a navigation that starts nothing exports nothing", () => {
		vi.useFakeTimers()
		const { buffer, navigations } = setup()
		navigations.start(pageload)
		vi.advanceTimersByTime(2_000)
		expect(buffer.drain()).toEqual([])
		vi.useRealTimers()
	})
	it("a capped navigation names the children it still waited on", () => {
		vi.useFakeTimers()
		const { buffer, navigations, start } = setup()
		navigations.start(pageload)
		start("maple/ReadAlertDestinations")
		start("LoadToasts")
		start("LoadToasts")
		markCommandSpan(start("ToastWork"))
		vi.advanceTimersByTime(30_000)
		const attributes = Option.map(
			Arr.findFirst(buffer.drain(), (span) => span.name === "pageload Services"),
			(span) => Arr.map(span.attributes, (kv) => [kv.key, kv.value] as const),
		)
		expect(Option.getOrElse(attributes, () => [])).toEqual(
			expect.arrayContaining([
				["maple.navigation.interrupted", { boolValue: true }],
				["maple.navigation.pending", { stringValue: "LoadToasts,maple/ReadAlertDestinations" }],
				["maple.navigation.pending_commands", { intValue: 1 }],
			]),
		)
		vi.useRealTimers()
	})

	it("a capped navigation names only the children that held it and the app would export", () => {
		vi.useFakeTimers()
		const { buffer, navigations, start } = setup(
			() => true,
			(name) => !Str.startsWith("internal/")(name),
		)
		navigations.start({ ...pageload, startTime: nowNanos() })
		start("maple/ReadServices")
		start("internal/Poll")
		markCommandSpan(start("ToastWork"))
		vi.advanceTimersByTime(30_000)
		const pending = Option.flatMap(
			Arr.findFirst(buffer.drain(), (span) => span.name === "pageload Services"),
			(span) => Arr.findFirst(span.attributes, (kv) => kv.key === "maple.navigation.pending"),
		)
		expect(Option.map(pending, (kv) => kv.value)).toEqual(
			Option.some({ stringValue: "maple/ReadServices" }),
		)
		vi.useRealTimers()
	})

	it("while the page is hidden only a child with traced work holds the navigation", () => {
		vi.useFakeTimers()
		const { buffer, navigations, start } = setup(() => true)
		navigations.start({ ...pageload, startTime: nowNanos() })
		const fetch = start("LoadServices")
		markCommandSpan(fetch)
		markSpanWorking(fetch)
		markCommandSpan(start("ToastWork"))
		// A query or any other child holds the navigation while hidden, traced work or not.
		const query = start("ReadServices")
		vi.advanceTimersByTime(1_000)
		// The fetch and the query are still in flight, so the page load waits for them.
		expect(buffer.drain()).toEqual([])
		fetch.end(nowNanos(), Exit.void)
		vi.advanceTimersByTime(200)
		expect(Arr.map(buffer.drain(), (span) => span.name)).toEqual(["LoadServices"])
		query.end(nowNanos(), Exit.void)
		vi.advanceTimersByTime(200)
		const parent = Arr.findFirst(buffer.drain(), (span) => span.name === "pageload Services")
		expect(Option.map(parent, (span) => Arr.map(span.attributes, (kv) => kv.key))).toEqual(
			Option.some(expect.arrayContaining(["maple.navigation.hidden"])),
		)
		expect(
			Option.map(parent, (span) =>
				Arr.map(span.attributes, (kv) => kv.key).includes("maple.navigation.interrupted"),
			),
		).toEqual(Option.some(false))
		vi.useRealTimers()
	})

	it("a page shown again before the quiet period ends waits for its Command again", () => {
		vi.useFakeTimers()
		let hidden = false
		const { buffer, navigations, start } = setup(() => hidden)
		navigations.start({ ...pageload, startTime: nowNanos() })
		markCommandSpan(start("ToastWork"))
		hidden = true
		navigations.visibilityChanged()
		vi.advanceTimersByTime(100)
		hidden = false
		navigations.visibilityChanged()
		vi.advanceTimersByTime(1_000)
		expect(buffer.drain()).toEqual([])
		vi.useRealTimers()
	})
})
