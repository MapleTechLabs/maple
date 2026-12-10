import { describe, expect, it, vi } from "@effect/vitest"
import { Context, Effect, Exit, Option, Array as Arr } from "effect"
import { nowNanos } from "../foldkit/tracer.js"
import { makeSpanBuffer } from "../shared/flushable-tracer.js"
import { releaseSpan, makeNavigations } from "./navigation.js"

const setup = () => {
	const buffer = makeSpanBuffer()
	const navigations = makeNavigations()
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
})
