import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	gzip,
	otlpKeepaliveRoom,
	postToIngest,
	reserveKeepalive,
	resetKeepaliveBudgetForTests,
	postSessionBlob,
	postSessionEventParts,
	postSessionEvents,
	postSessionMeta,
	resetRefusedChannelsForTests,
	SDK_HINT_HEADER,
	sdkHint,
} from "./transport"
import * as Arr from "effect/Array"

const CONFIG = {
	endpoint: "https://ingest.test",
	ingestKey: "k",
	sdk: "maple-test/0.0.0",
	maskAllInputs: false,
	maskAllText: false,
}

/** The RequestInit of the last fetch the transport issued. */
const lastInit = (fetchMock: ReturnType<typeof vi.fn>): RequestInit =>
	fetchMock.mock.calls.at(-1)?.[1] as RequestInit

describe("reserveKeepalive", () => {
	beforeEach(() => resetKeepaliveBudgetForTests())

	it("passes small bodies through", () => {
		expect(reserveKeepalive(true, 1_024)).toBeTypeOf("function")
	})

	it("drops keepalive past the budget", () => {
		// The browser rejects an over-budget keepalive request outright, so a
		// normal request the page may not outlive is still the better bet.
		expect(reserveKeepalive(true, 64 * 1024)).toBeUndefined()
	})

	it("shares one budget across concurrent writes", () => {
		const first = reserveKeepalive(true, 30 * 1024)
		expect(first).toBeTypeOf("function")
		expect(reserveKeepalive(true, 30 * 1024)).toBeUndefined()
		first?.()
		expect(reserveKeepalive(true, 30 * 1024)).toBeTypeOf("function")
	})

	it("caps OTLP's own share and leaves the rest of the budget to the others", () => {
		expect(reserveKeepalive(true, 30 * 1024, true)).toBeTypeOf("function")
		expect(reserveKeepalive(true, 4 * 1024, true)).toBeUndefined()
		expect(reserveKeepalive(true, 16 * 1024)).toBeTypeOf("function")
	})

	it("lets OTLP reserve next to session writes that came first", () => {
		// Other writes count against the total only, not against OTLP's share.
		const session = reserveKeepalive(true, 28 * 1024)
		expect(otlpKeepaliveRoom()).toBe(20 * 1024)
		const otlp = reserveKeepalive(true, 16 * 1024, true)
		expect(otlp).toBeTypeOf("function")
		expect(otlpKeepaliveRoom()).toBe(4 * 1024)
		session?.()
		expect(otlpKeepaliveRoom()).toBe(16 * 1024)
		otlp?.()
		expect(otlpKeepaliveRoom()).toBe(32 * 1024)
	})

	it("never turns keepalive on for a caller that didn't ask", () => {
		expect(reserveKeepalive(false, 1)).toBeUndefined()
	})

	it("ends a still-open response body before releasing the reservation", async () => {
		let cancelled = false
		const body = new ReadableStream({
			cancel() {
				cancelled = true
			},
		})
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { status: 202 })),
		)
		const result = await postToIngest("https://ingest.test/x", {}, "x".repeat(40 * 1024), true)
		expect(result.ok).toBe(true)
		expect(cancelled).toBe(true)
		// Released once the body ended, so the next unload write gets the whole budget.
		expect(reserveKeepalive(true, 40 * 1024)).toBeTypeOf("function")
		vi.unstubAllGlobals()
	})
})

describe("transport", () => {
	let fetchMock: ReturnType<typeof vi.fn>

	beforeEach(() => {
		resetKeepaliveBudgetForTests()
		resetRefusedChannelsForTests()
		fetchMock = vi.fn(async () => new Response(null, { status: 202 }))
		vi.stubGlobal("fetch", fetchMock)
	})
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("posts metadata as a single NDJSON row with the ingest key", async () => {
		await postSessionMeta(CONFIG, { session_id: "s1", status: "ended" })

		expect(fetchMock).toHaveBeenCalledWith(
			"https://ingest.test/v1/sessionReplays/meta",
			expect.objectContaining({ method: "POST" }),
		)
		const init = lastInit(fetchMock)
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k")
		expect(init.body).toBe(`${JSON.stringify({ session_id: "s1", status: "ended" })}\n`)
	})

	it("posts without Authorization when no ingest key is set, for a proxy to add", async () => {
		await postSessionMeta({ ...CONFIG, ingestKey: undefined }, { session_id: "s1" })

		const headers = lastInit(fetchMock).headers as Record<string, string>
		expect(headers).not.toHaveProperty("Authorization")
		expect(headers["x-maple-sdk"]).toBe(CONFIG.sdk)
	})

	it("drops keepalive on an oversized metadata row rather than losing it", async () => {
		// Realistic shape: 32-hex-char trace ids, the field that used to grow
		// without bound over a long session.
		const row = {
			session_id: "s1",
			trace_ids: Array.from({ length: 2_000 }, (_, i) => String(i).padStart(32, "0")),
		}
		await postSessionMeta(CONFIG, row, true)

		expect(lastInit(fetchMock).keepalive).toBe(false)
	})

	it("keeps keepalive on a normal-sized row", async () => {
		await postSessionMeta(CONFIG, { session_id: "s1" }, true)

		expect(lastInit(fetchMock).keepalive).toBe(true)
	})

	it("hands the caller's abort signal to fetch", async () => {
		const { signal } = new AbortController()
		await postToIngest("https://ingest.test/x", {}, "x", true, { signal })

		expect(lastInit(fetchMock).signal).toBe(signal)
	})

	it("sends an OTLP body past OTLP's share without keepalive", async () => {
		const body = "x".repeat(40 * 1024)
		await postToIngest("https://ingest.test/x", {}, body, true, { otlp: true })
		expect(lastInit(fetchMock).keepalive).toBe(false)

		await postToIngest("https://ingest.test/x", {}, body, true)
		expect(lastInit(fetchMock).keepalive).toBe(true)
	})

	it("writes one NDJSON line per event and skips an empty batch", async () => {
		await postSessionEvents(CONFIG, [])
		expect(fetchMock).not.toHaveBeenCalled()

		await postSessionEvents(CONFIG, [{ seq: 0 }, { seq: 1 }])
		expect(lastInit(fetchMock).body).toBe('{"seq":0}\n{"seq":1}\n')
	})

	it("stamps the SDK identity hint on every request", async () => {
		// Ingest records this as `maple.sdk`; without it a rejected browser
		// request carries nothing that says which SDK build produced it.
		const CHUNK = { sessionId: "s1", chunkSeq: 0, isCheckpoint: true, eventCount: 1, durationMs: 0 }
		await postSessionMeta(CONFIG, { session_id: "s1" })
		expect((lastInit(fetchMock).headers as Record<string, string>)[SDK_HINT_HEADER]).toBe(
			"maple-test/0.0.0",
		)
		await postSessionEvents(CONFIG, [{ seq: 0 }])
		expect((lastInit(fetchMock).headers as Record<string, string>)[SDK_HINT_HEADER]).toBe(
			"maple-test/0.0.0",
		)
		await postSessionBlob(CONFIG, CHUNK, new Uint8Array([0x1f, 0x8b]))
		expect((lastInit(fetchMock).headers as Record<string, string>)[SDK_HINT_HEADER]).toBe(
			"maple-test/0.0.0",
		)
		expect(sdkHint("maple-browser", "1.2.3")).toBe("maple-browser/1.2.3")
	})

	it("reports how ingest answered a chunk, and 413 as the session being exhausted", async () => {
		const CHUNK = { sessionId: "s1", chunkSeq: 0, isCheckpoint: true, eventCount: 1, durationMs: 0 }
		const bytes = new Uint8Array([0x1f, 0x8b])
		expect(await postSessionBlob(CONFIG, CHUNK, bytes)).toBe("accepted")
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 413 }))
		expect(await postSessionBlob(CONFIG, CHUNK, bytes)).toBe("exhausted")
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 400 }))
		expect(await postSessionBlob(CONFIG, CHUNK, bytes)).toBe("rejected")
		vi.spyOn(console, "warn").mockImplementation(() => {})
		fetchMock.mockRejectedValueOnce(new Error("network down"))
		expect(await postSessionBlob(CONFIG, CHUNK, bytes)).toBe("failed")
	})

	it("reports how ingest answered an events batch", async () => {
		expect(await postSessionEvents(CONFIG, [{ seq: 0 }])).toBe("accepted")
		for (const [status, outcome] of [
			[503, "retry"],
			[429, "retry"],
			[400, "rejected"],
		] as const) {
			fetchMock.mockResolvedValueOnce(new Response(null, { status }))
			expect(await postSessionEvents(CONFIG, [{ seq: 0 }])).toBe(outcome)
		}
	})

	it("lets a re-init with another key send where the previous key was refused", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
		expect(await postSessionEvents({ ...CONFIG, ingestKey: "placeholder" }, [{ seq: 0 }])).toBe("refused")
		expect(await postSessionEvents({ ...CONFIG, ingestKey: "placeholder" }, [{ seq: 1 }])).toBe("refused")
		expect(await postSessionEvents({ ...CONFIG, ingestKey: "real" }, [{ seq: 2 }])).toBe("accepted")
		expect(fetchMock).toHaveBeenCalledTimes(2)
		warn.mockRestore()
	})

	it.each([401, 402, 403, 404])(
		"stops a channel for the rest of the page once ingest answers %i",
		async (status) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const CHUNK = { sessionId: "s1", chunkSeq: 0, isCheckpoint: true, eventCount: 1, durationMs: 0 }
			fetchMock.mockResolvedValueOnce(new Response(null, { status }))
			expect(await postSessionEvents(CONFIG, [{ seq: 0 }])).toBe("refused")
			expect(await postSessionEvents(CONFIG, [{ seq: 1 }])).toBe("refused")
			expect(fetchMock).toHaveBeenCalledTimes(1)
			expect(warn).toHaveBeenCalledTimes(1)
			// Other channels have their own answer.
			expect(await postSessionBlob(CONFIG, CHUNK, new Uint8Array([0x1f, 0x8b]))).toBe("accepted")
			fetchMock.mockResolvedValueOnce(new Response(null, { status }))
			expect(await postSessionBlob(CONFIG, CHUNK, new Uint8Array([0x1f, 0x8b]))).toBe("refused")
			await postSessionMeta(CONFIG, { session_id: "s1" })
			fetchMock.mockResolvedValueOnce(new Response(null, { status }))
			await postSessionMeta(CONFIG, { session_id: "s1" })
			await postSessionMeta(CONFIG, { session_id: "s1" })
			expect(fetchMock).toHaveBeenCalledTimes(5)
			warn.mockRestore()
		},
	)

	it("writes lone surrogates as U+FFFD, so one bad string cannot cost ingest the batch", async () => {
		await postSessionEvents(CONFIG, [{ message: "cut \ud83d" }])
		await postSessionMeta(CONFIG, { url: "\udc00tail" })
		const bodies = await Promise.all(
			fetchMock.mock.calls.map((call) => new Response((call[1] as RequestInit).body).text()),
		)
		expect(bodies).toEqual(['{"message":"cut \\ufffd"}\n', '{"url":"\\ufffdtail"}\n'])
	})

	it("on the way out, sends the rows that fit the keepalive room with keepalive and the rest without", async () => {
		// Another unload write already holds most of the budget.
		const release = reserveKeepalive(true, 40 * 1024)
		const rows = Array.from({ length: 20 }, (_, seq) => ({ seq, message: "x".repeat(1_000) }))
		expect(await postSessionEvents(CONFIG, rows, true)).toBe("accepted")
		const sent = await Promise.all(
			fetchMock.mock.calls.map(async (call) => {
				const init = call[1] as RequestInit
				const body = await new Response(init.body).text()
				return { keepalive: init.keepalive, bytes: new TextEncoder().encode(body).byteLength, body }
			}),
		)
		expect(sent.map((part) => part.keepalive)).toEqual([true, false])
		expect(Arr.getUnsafe(sent, 0).bytes).toBeLessThanOrEqual(8 * 1024)
		// SAFETY: each line is one of the rows above, serialized by the transport.
		const seqs = sent.flatMap((part) =>
			part.body
				.trim()
				.split("\n")
				.map((line) => (JSON.parse(line) as { seq: number }).seq),
		)
		expect(seqs).toEqual(rows.map((row) => row.seq))
		release?.()
	})

	it("answers each part of a split keepalive batch with its own rows, so a stored part is not resent", async () => {
		const release = reserveKeepalive(true, 40 * 1024)
		const rows = Array.from({ length: 20 }, (_, seq) => ({ seq, message: "x".repeat(1_000) }))
		fetchMock
			.mockResolvedValueOnce(new Response(null, { status: 200 }))
			.mockResolvedValueOnce(new Response(null, { status: 429 }))
		const parts = await postSessionEventParts(CONFIG, rows, true)

		expect(parts.map((part) => part.outcome)).toEqual(["accepted", "retry"])
		expect(parts.flatMap((part) => part.rows)).toEqual(rows)
		expect(Arr.getUnsafe(parts, 0).rows.length).toBeGreaterThan(0)
		release?.()
	})

	it("never throws into the host app when ingest is unreachable", async () => {
		fetchMock.mockRejectedValue(new Error("network down"))
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

		await expect(postSessionMeta(CONFIG, { session_id: "s1" })).resolves.toBeUndefined()
		// No response: the one outcome the event sink resends.
		await expect(postSessionEvents(CONFIG, [{ seq: 0 }])).resolves.toBe("failed")
		// Says what failed and nothing about replay or a retry: metadata-only
		// sessions post these too, and what happens next is the caller's policy.
		expect(warn.mock.calls.map(([message]) => message)).toEqual([
			"[maple] session metadata POST failed:",
			"[maple] session events POST failed:",
		])
	})
})

describe("gzip", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("produces a complete gzip stream", async () => {
		const out = await gzip(new TextEncoder().encode('[{"type":2,"timestamp":1}]'))
		expect([out[0], out[1], out[2]]).toEqual([0x1f, 0x8b, 0x08])
		expect(out.length).toBeGreaterThanOrEqual(18)
	})

	it("round-trips through DecompressionStream", async () => {
		const body = `[${Array.from({ length: 200 }, (_, i) => `{"type":3,"timestamp":${i}}`).join(",")}]`
		const out = await gzip(new TextEncoder().encode(body))
		const stream = new DecompressionStream("gzip")
		const writer = stream.writable.getWriter()
		const written = writer.write(out as BufferSource).then(() => writer.close())
		const [buffer] = await Promise.all([new Response(stream.readable).arrayBuffer(), written])
		expect(new TextDecoder().decode(buffer)).toBe(body)
	})

	// The production failure: a torn-down page left `arrayBuffer()` resolving
	// with only the bytes already flushed, and the caller posted the stub as if
	// it were a chunk. Compression that cannot complete must throw, not truncate.
	it("rejects a truncated stream instead of returning it", async () => {
		// `stubGlobal` rather than assigning `globalThis.CompressionStream`: the
		// stub only has to emit bytes, and reaching the real constructor's type
		// would take a cast that discards exactly the evidence being tested.
		class TruncatingStream {
			readonly readable = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array([0x1f, 0x8b, 0x08]))
					controller.close()
				},
			})
			readonly writable = new WritableStream()
		}
		vi.stubGlobal("CompressionStream", TruncatingStream)
		await expect(gzip(new TextEncoder().encode("[]"))).rejects.toThrow(/not a complete gzip stream/)
	})

	it("still produces gzip any inflater reads where CompressionStream does not exist", async () => {
		vi.stubGlobal("CompressionStream", undefined)
		const body = `[${Array.from({ length: 50 }, (_, i) => `{"type":3,"timestamp":${i}}`).join(",")}]`
		const out = await gzip(new TextEncoder().encode(body))
		vi.unstubAllGlobals()
		const inflated = await new Response(
			new Blob([new Uint8Array(out)]).stream().pipeThrough(new DecompressionStream("gzip")),
		).text()
		expect(inflated).toBe(body)
	})
})
