// SAFETY-FILE: JSON parsed in this test is the OTLP body the exporter under test serialized.
import {
	configurePrivacy,
	resetConsentForTests,
	setConsent,
	OTLP_UNLOAD_TAIL_BYTES,
} from "@maple/browser-session"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetKeepaliveBudgetForTests } from "../../browser-session/src/platform/transport"
import { stashSpans, resetOfflineForTests } from "./offline"
import { flushUnloading, newestFirstOnExit, OtlpExporter } from "./otlp"
import { JsonTraceSerializer } from "./sdk/otlp-json"
import type { ReadableSpan } from "./sdk/span"
import { InMemorySpanExporter, SimpleSpanProcessor } from "./sdk/testing"
import { TracerProvider } from "./sdk/tracer"

const TRACES = "https://ingest.test/v1/traces"
const KIB = 1024

/** `count` finished spans named `s0`, `s1`, ... of roughly `padBytes` each. */
const spans = (count: number, padBytes = 0): ReadableSpan[] => {
	const memory = new InMemorySpanExporter()
	const tracer = new TracerProvider({
		spanProcessors: [new SimpleSpanProcessor({ exporter: memory })],
	}).getTracer("t")
	for (let i = 0; i < count; i++) {
		tracer.startSpan(`s${i}`, { attributes: { pad: "x".repeat(padBytes) } }).end()
	}
	return memory.getFinishedSpans()
}

interface Sent {
	readonly url: string
	readonly keepalive: boolean
	readonly bytes: number
	/** Span names in the body, in order. */
	readonly names: string[]
	readonly headers: Record<string, string>
}

interface OtlpBody {
	readonly resourceSpans: ReadonlyArray<{
		readonly scopeSpans: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly name: string }> }>
	}>
}

const sent: Sent[] = []
/** What ingest answers, one entry per request; the last one repeats. */
let answers: Array<number | Error | "pending"> = [200]

beforeEach(() => {
	vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
		const body = init.body
		const names =
			body instanceof Uint8Array
				? (JSON.parse(new TextDecoder().decode(body)) as OtlpBody).resourceSpans.flatMap((resource) =>
						resource.scopeSpans.flatMap((scope) => scope.spans.map((span) => span.name)),
					)
				: []
		sent.push({
			url,
			keepalive: init.keepalive === true,
			bytes: body instanceof Uint8Array ? body.byteLength : typeof body === "string" ? body.length : 0,
			names,
			headers: init.headers as Record<string, string>,
		})
		const answer = answers.length > 1 ? answers.shift() : answers[0]
		if (answer instanceof Error) return Promise.reject(answer)
		if (answer === "pending") {
			// In flight until its signal aborts it.
			return new Promise((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
			})
		}
		return Promise.resolve(new Response(null, answer === undefined ? undefined : { status: answer }))
	})
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	resetKeepaliveBudgetForTests()
	resetOfflineForTests()
	resetConsentForTests()
	sent.length = 0
	answers = [200]
})

const otlp = (stash?: typeof stashSpans) =>
	new OtlpExporter<ReadableSpan>(TRACES, { authorization: "Bearer k" }, JsonTraceSerializer, stash)

/** Export one batch, collecting every result the exporter reports for it. */
const exportBatch = (
	exporter: { export: OtlpExporter<ReadableSpan>["export"] },
	batch: ReadableSpan[],
): Array<{ code: number; error?: Error }> => {
	const results: Array<{ code: number; error?: Error }> = []
	exporter.export(batch, (result) => results.push(result))
	return results
}

const names = (batch: ReadableSpan[]): string[] => batch.map((span) => span.name)

describe("OtlpExporter", () => {
	it("waits for the response and callback when a synchronous fetch hook flushes", async () => {
		vi.useFakeTimers()
		const exporter = otlp()
		const order: string[] = []
		let answer = (): void => {}
		vi.stubGlobal("fetch", () => {
			void exporter.forceFlush().then(() => order.push("flush"))
			return new Promise<Response>((resolve) => (answer = () => resolve(new Response(null))))
		})
		exporter.export(spans(1), () => order.push("callback"))
		await vi.advanceTimersByTimeAsync(0)
		expect(order).toEqual([])
		answer()
		await exporter.shutdown()
		expect(order).toEqual(["callback", "flush"])
	})

	it("releases the in-flight reservation when serialization throws", async () => {
		const exporter = new OtlpExporter(
			TRACES,
			{},
			{
				serializeRequest() {
					throw new Error("serialization failed")
				},
			},
		)
		expect(() => exporter.export([], () => {})).toThrow("serialization failed")
		await exporter.forceFlush()
	})

	it("posts a batch as one OTLP/JSON keepalive request with the ingest headers", async () => {
		const results = exportBatch(otlp(), spans(2))
		await vi.waitFor(() => expect(results).toEqual([{ code: 0 }]))

		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({ url: TRACES, keepalive: true, names: ["s0", "s1"] })
		expect(sent[0]?.headers).toEqual({ authorization: "Bearer k", "content-type": "application/json" })
	})

	it.each([false, true])("discards a retry after withdrawal (re-grant: %s)", async (regrant) => {
		vi.useFakeTimers()
		configurePrivacy({ requireConsent: true })
		setConsent(true)
		answers = [503, 200]
		const results = exportBatch(otlp(), spans(1))
		await vi.advanceTimersByTimeAsync(100)
		setConsent(false)
		if (regrant) setConsent(true)
		await vi.advanceTimersByTimeAsync(2_000)
		expect(sent).toHaveLength(1)
		expect(results).toEqual([{ code: 0 }])
	})
})

describe("newestFirstOnExit", () => {
	const size = (batch: ReadableSpan[]): number =>
		JsonTraceSerializer.serializeRequest(batch)?.byteLength ?? 0

	it("sends the newest spans first under keepalive when unloading, the rest second", () => {
		vi.useFakeTimers()
		answers = ["pending"]
		const batch = spans(60, KIB)
		expect(size(batch)).toBeGreaterThan(60 * KIB)
		const exporter = newestFirstOnExit(otlp(), JsonTraceSerializer)
		flushUnloading(() => exportBatch(exporter, batch))

		// Both requests exist before the unload handler would have returned.
		expect(sent).toHaveLength(2)
		const [tail, older] = sent
		const tailCount = tail?.names.length ?? 0
		expect(tail?.keepalive).toBe(true)
		expect(tail?.bytes).toBeLessThanOrEqual(OTLP_UNLOAD_TAIL_BYTES)
		expect(tail?.names).toEqual(names(batch).slice(-tailCount))
		// As many as fit: one more span would have passed the limit.
		expect(size(batch.slice(-tailCount - 1))).toBeGreaterThan(OTLP_UNLOAD_TAIL_BYTES)
		// Past OTLP's share, so plain; and no span is in both requests.
		expect(older?.keepalive).toBe(false)
		expect(older?.names).toEqual(names(batch).slice(0, -tailCount))
	})

	it("stops splitting once an unload flush that threw has returned", () => {
		expect(() =>
			flushUnloading(() => {
				throw new Error("flush failed")
			}),
		).toThrow("flush failed")
		exportBatch(newestFirstOnExit(otlp(), JsonTraceSerializer), spans(60, KIB))
		expect(sent).toHaveLength(1)
	})
})
