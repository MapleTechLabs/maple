import { configurePrivacy, resetConsentForTests, setConsent } from "@maple/browser-session"
import { afterEach, describe, expect, it } from "vitest"
import { attachSpanStash, stashSpans, resetOfflineForTests } from "./offline"
import type { ReadableSpan } from "./sdk/span"
import { InMemorySpanExporter, SimpleSpanProcessor } from "./sdk/testing"
import { TracerProvider } from "./sdk/tracer"

const finishedSpans = (...names: string[]): ReadableSpan[] => {
	const memory = new InMemorySpanExporter()
	const tracer = new TracerProvider({
		spanProcessors: [new SimpleSpanProcessor({ exporter: memory })],
	}).getTracer("t")
	for (const name of names) tracer.startSpan(name).end()
	return memory.getFinishedSpans()
}

afterEach(() => {
	resetOfflineForTests()
	resetConsentForTests()
})

describe("stashSpans", () => {
	it("hands failed batches to the stash, holding them until it is attached", () => {
		stashSpans(finishedSpans("early"))
		const stashed: ReadableSpan[][] = []
		attachSpanStash((batch) => stashed.push(batch))
		stashSpans(finishedSpans("late"))
		expect(stashed.map((batch) => batch[0]?.name)).toEqual(["early", "late"])
	})

	it("drops held batches when consent changes before the deferred queue attaches", () => {
		configurePrivacy({ requireConsent: true, persistence: "memory" })
		setConsent(true)
		stashSpans(finishedSpans("revoked"))
		setConsent(false)
		setConsent(true)
		stashSpans(finishedSpans("current"))
		const stashed: ReadableSpan[][] = []
		attachSpanStash((batch) => stashed.push(batch))
		expect(stashed.map((batch) => batch[0]?.name)).toEqual(["current"])
	})

	it("drops batches it held when the stash is detached, so a later session never sends them", () => {
		stashSpans(finishedSpans("old session"))
		attachSpanStash(undefined)
		const stashed: ReadableSpan[][] = []
		attachSpanStash((batch) => stashed.push(batch))
		expect(stashed).toEqual([])
	})
})
