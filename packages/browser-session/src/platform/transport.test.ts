import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { gzip, postSessionBlob } from "../replay/blob-transport"
import {
	reserveKeepalive,
	resetKeepaliveBudgetForTests,
	postSessionEvents,
	postSessionMeta,
	resetRefusedChannelsForTests,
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

	it("shares one budget across concurrent writes", () => {
		const first = reserveKeepalive(true, 30 * 1024)
		expect(first).toBeTypeOf("function")
		expect(reserveKeepalive(true, 30 * 1024)).toBeUndefined()
		first?.()
		expect(reserveKeepalive(true, 30 * 1024)).toBeTypeOf("function")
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

	describe("replay upload limits", () => {
		const chunk = { sessionId: "s1", chunkSeq: 0, isCheckpoint: true, eventCount: 1, durationMs: 0 }
		const post = (seq = 0) =>
			postSessionBlob(CONFIG, { ...chunk, chunkSeq: seq }, new Uint8Array([0x1f, 0x8b]), true)
		const headers = { "x-maple-replay-exhausted": "1" }

		it("halts only for the session budget marker on a 413", async () => {
			fetchMock.mockResolvedValueOnce(new Response(null, { status: 413, headers }))
			expect(await post()).toBe("exhausted")
			fetchMock.mockResolvedValueOnce(new Response(null, { status: 503, headers }))
			expect(await post(1)).toBe("retry")
		})

		it.each([null, "Request body too large", "decompressed replay chunk too large"])(
			"drops only the rejected request for a 413 without the marker (%s)",
			async (message) => {
				const body =
					message && JSON.stringify({ error: { code: "ingest_payload_too_large", message } })
				fetchMock.mockResolvedValueOnce(new Response(body, { status: 413 }))
				expect(await post()).toBe("rejected")
				expect(await post(1)).toBe("accepted")
				expect(fetchMock).toHaveBeenCalledTimes(2)
			},
		)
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
})

describe("gzip", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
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
})
