import { describe, expect, it, vi } from "@effect/vitest"
import { Array as Arr, Context, Effect, Exit, Option } from "effect"
import { makeSpanBuffer } from "../shared/flushable-tracer.js"
import { nowNanos } from "../shared/time.js"
import { markCommandSpan, markSpanWorking, makeNavigations } from "./navigation.js"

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
})
