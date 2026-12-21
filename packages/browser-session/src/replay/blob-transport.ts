// Replay-only gzip compression and blob upload transport. Kept out of
// `platform/transport.ts` so the eager bundle does not pay for CompressionStream,
// CRC32/stored-gzip fallback or blob POST plumbing on unsampled page loads.
import {
	type IngestConfig,
	ingestHeaders,
	isRefused,
	outcomeOf,
	postToIngest,
	warnDropped,
} from "../platform/transport"

/**
 * Smallest well-formed gzip stream: a 10-byte header plus an 8-byte trailer.
 * Anything shorter cannot carry a complete member, whatever it contains.
 */
const GZIP_MIN_BYTES = 18

/**
 * gzip a byte buffer using the native CompressionStream (no library).
 *
 * Throws rather than returning a partial stream. The write and close promises
 * used to be discarded, so a page torn down mid-compression still resolved
 * `arrayBuffer()` — with only the bytes already flushed — and the caller posted
 * a 3-byte header stub as if it were a complete chunk. Ingest rejected those as
 * corrupt gzip; they were 82% of all replay-blob failures, overwhelmingly from
 * crawlers, which tear the page down on nearly every session.
 */
export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
	// Safari before 16.4 and Firefox before 113: valid gzip, just not smaller.
	if (typeof CompressionStream !== "function") return gzipStored(bytes)
	const stream = new CompressionStream("gzip")
	const writer = stream.writable.getWriter()
	// Both halves are started before either is awaited: awaiting the write first
	// deadlocks once the chunk exceeds the stream's internal queue, because
	// nothing is draining the readable end yet.
	const written = writer.write(bytes as BufferSource).then(() => writer.close())
	const [buffer] = await Promise.all([new Response(stream.readable).arrayBuffer(), written])
	const out = new Uint8Array(buffer)
	if (out.length < GZIP_MIN_BYTES || out[0] !== 0x1f || out[1] !== 0x8b || out[2] !== 0x08) {
		throw new Error(`gzip produced ${out.length} bytes, not a complete gzip stream`)
	}
	return out
}

let crcTable: Uint32Array | undefined

function crc32(bytes: Uint8Array): number {
	if (!crcTable) {
		crcTable = new Uint32Array(256)
		for (let n = 0; n < 256; n++) {
			let c = n
			for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
			crcTable[n] = c >>> 0
		}
	}
	let crc = 0xffffffff
	for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
	return (crc ^ 0xffffffff) >>> 0
}

/** Largest payload of one stored (uncompressed) deflate block. */
const STORED_BLOCK_BYTES = 0xffff

/**
 * gzip with stored deflate blocks: valid gzip any inflater reads, built
 * synchronously and not compressed. For a page going away, where
 * `CompressionStream` never resolves: a request has to be issued before the
 * document is torn down, and nothing after the first await runs by then.
 */
export function gzipStored(bytes: Uint8Array): Uint8Array {
	const blocks = Math.max(1, Math.ceil(bytes.length / STORED_BLOCK_BYTES))
	const out = new Uint8Array(10 + blocks * 5 + bytes.length + 8)
	const view = new DataView(out.buffer)
	// ID1 ID2 CM=deflate FLG=0 MTIME=0 XFL=0 OS=unknown
	out.set([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0xff])
	let at = 10
	for (let block = 0; block < blocks; block++) {
		const start = block * STORED_BLOCK_BYTES
		const length = Math.min(STORED_BLOCK_BYTES, bytes.length - start)
		out[at] = block === blocks - 1 ? 1 : 0
		view.setUint16(at + 1, length, true)
		view.setUint16(at + 3, ~length & 0xffff, true)
		out.set(bytes.subarray(start, start + length), at + 5)
		at += 5 + length
	}
	view.setUint32(at, crc32(bytes), true)
	view.setUint32(at + 4, bytes.length >>> 0, true)
	return out
}

export interface ChunkMeta {
	readonly sessionId: string
	readonly chunkSeq: number
	readonly isCheckpoint: boolean
	readonly eventCount: number
	readonly durationMs: number
}

/**
 * Only an explicit session budget refusal is `"exhausted"`. An oversized
 * request is `"rejected"` and later chunks may still fit. Other responses
 * follow `PostOutcome`.
 */
export type BlobPostOutcome = "accepted" | "retry" | "refused" | "rejected" | "exhausted" | "failed"

/** POST a gzipped rrweb event chunk. */
export async function postSessionBlob(
	config: IngestConfig,
	meta: ChunkMeta,
	gzipped: Uint8Array,
	keepalive = false,
): Promise<BlobPostOutcome> {
	const url = `${config.endpoint}/v1/sessionReplays/blob`
	if (isRefused(config, url)) return "refused"
	try {
		const response = await postToIngest(
			url,
			{
				...ingestHeaders(config),
				"content-type": "application/octet-stream",
				"x-maple-session-id": meta.sessionId,
				"x-maple-chunk-seq": String(meta.chunkSeq),
				"x-maple-is-checkpoint": meta.isCheckpoint ? "1" : "0",
				"x-maple-event-count": String(meta.eventCount),
				"x-maple-duration-ms": String(meta.durationMs),
			},
			gzipped,
			keepalive,
		)
		if (response.status === 413 && response.exhausted) return "exhausted"
		return outcomeOf(config, url, response.status)
	} catch (error) {
		// Best-effort.
		warnDropped("blob PUT", error)
		return "failed"
	}
}
