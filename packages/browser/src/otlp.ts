// OTLP/JSON export for spans and log records over the session transport, so
// every keepalive request this SDK sends spends from one budget. The browser
// caps a document's in-flight keepalive bodies at 64 KiB combined; an exporter
// keeping an account of its own could push a session row past that.
import {
	currentConsentGrant,
	OTLP_UNLOAD_TAIL_BYTES,
	otlpKeepaliveRoom,
	postToIngest,
} from "@maple/browser-session"
import { beginExport } from "./sdk/inflight"
import type { Serializer } from "./sdk/otlp-json"
import type { ExportResult } from "./sdk/span"

// Timeout and retryable statuses of OpenTelemetry's OTLP/HTTP exporter, which this replaces.
const EXPORT_TIMEOUT_MS = 10_000
const RETRYABLE_STATUS = [429, 502, 503, 504]

interface Exporter<T> {
	export(items: T[], callback: (result: ExportResult) => void, leaveFree?: number): void
	forceFlush(): Promise<void>
	shutdown(): Promise<void>
}

/**
 * Send one body, retrying with a jittered backoff (1s, growing 1.5x) until the
 * next wait would pass the deadline. The first request is issued before this
 * returns, which an unload flush needs. Keepalive is asked for only while
 * `leaveFree` bytes of OTLP's room would remain after the body.
 */
async function send(
	url: string,
	headers: Record<string, string>,
	body: Uint8Array,
	leaveFree: number,
	grant: WeakSet<object> | undefined,
): Promise<ExportResult> {
	const deadline = Date.now() + EXPORT_TIMEOUT_MS
	let timeoutMs = EXPORT_TIMEOUT_MS
	let backoff = 1_000
	while (grant && grant === currentConsentGrant()) {
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), timeoutMs)
		const keepalive = body.byteLength + leaveFree <= otlpKeepaliveRoom()
		const failure = await postToIngest(url, headers, body, keepalive, {
			signal: controller.signal,
			otlp: true,
		})
			.then(
				(response) =>
					response.ok
						? undefined
						: {
								error: new Error(`OTLP export failed: ${response.status}`),
								retryable: RETRYABLE_STATUS.includes(response.status),
							},
				// A network error is a TypeError; the timeout's abort is not, and ends the export.
				(cause: unknown) => ({
					error: new Error("OTLP export failed", { cause }),
					retryable: cause instanceof TypeError,
				}),
			)
			.finally(() => clearTimeout(timer))
		if (!failure || grant !== currentConsentGrant()) return { code: 0 }
		const wait = backoff * (0.8 + Math.random() * 0.4)
		// A retry may run for what was left when it was scheduled.
		timeoutMs = deadline - Date.now()
		if (!failure.retryable || wait > timeoutMs) return { code: 1, error: failure.error }
		backoff *= 1.5
		await new Promise((resolve) => setTimeout(resolve, wait))
	}
	// Discard like a filtered batch. Reporting failure would enqueue it for offline delivery.
	return { code: 0 }
}

/** Exports each batch as one OTLP/JSON request to `url`. */
export class OtlpExporter<T> implements Exporter<T> {
	private readonly inflight = new Set<Promise<void>>()

	constructor(
		private readonly url: string,
		private readonly headers: Record<string, string>,
		private readonly serializer: Serializer<T>,
		/** A failed part of an exit split is stashed independently of the part that landed. */
		private readonly stash?: ((items: T[]) => void) | undefined,
	) {}

	export(items: T[], callback: (result: ExportResult) => void, leaveFree = 0): void {
		const finish = beginExport(this.inflight)
		try {
			const grant = currentConsentGrant()
			const body = this.serializer.serializeRequest(items)
			if (!body) {
				finish()
				callback({ code: 1 })
				return
			}
			const headers = { ...this.headers, "content-type": "application/json" }
			void send(this.url, headers, body, leaveFree, grant)
				.then((result) => {
					if (result.code !== 0 && grant === currentConsentGrant()) this.stash?.(items)
					callback(result)
				})
				// A callback that throws must not surface in the host page or fail a later shutdown.
				.then(finish, finish)
		} catch (error) {
			// Synchronous serialization errors still belong to the batch processor.
			finish()
			throw error
		}
	}

	/** Resolves once every export in flight has reported its result. */
	async forceFlush(): Promise<void> {
		await Promise.all(this.inflight)
	}

	shutdown(): Promise<void> {
		return this.forceFlush()
	}
}

let unloading = false

/**
 * Run a `pagehide` flush. The document still reads as visible there, so the
 * flush says it is leaving; `flush` must issue its exports before it returns.
 */
export function flushUnloading(flush: () => void): void {
	unloading = true
	try {
		flush()
	} finally {
		unloading = false
	}
}

/**
 * The newest items whose body fits what keepalive has room for right now, at
 * most `OTLP_UNLOAD_TAIL_BYTES`, then everything older. No split when nothing
 * or everything fits.
 */
export function newestFirst<T>(items: T[], serializer: Serializer<T>): T[][] {
	const limit = Math.min(OTLP_UNLOAD_TAIL_BYTES, otlpKeepaliveRoom())
	const size = (from: number): number => serializer.serializeRequest(items.slice(from))?.byteLength ?? 0
	let start = items.length
	while (start > 0 && size(start - 1) <= limit) start -= 1
	return start > 0 && start < items.length ? [items.slice(start), items.slice(0, start)] : [items]
}

/**
 * A hidden or unloading document may not live to see a response, and a plain
 * request is terminated with it. There each batch becomes two exports: its
 * newest items first, in a body small enough for keepalive, then the rest,
 * which keeps keepalive while it fits and leaves `olderReserve` bytes of room
 * for what is flushed after it. Each goes through `inner` on its own, so only
 * the part that failed is queued. `leaving` covers a pipeline whose exit flush
 * exports after `flushUnloading` has returned.
 */
export function newestFirstOnExit<T>(
	inner: Exporter<T>,
	serializer: Serializer<T>,
	olderReserve = 0,
	leaving: () => boolean = () => false,
): Exporter<T> {
	return {
		export(items, callback) {
			const hidden = globalThis.document?.visibilityState === "hidden"
			const parts = unloading || hidden || leaving() ? newestFirst(items, serializer) : [items]
			let pending = parts.length
			let failed: ExportResult | undefined
			for (const [index, part] of parts.entries()) {
				inner.export(
					part,
					(result) => {
						if (result.code !== 0) failed = result
						pending -= 1
						if (pending === 0) callback(failed ?? result)
					},
					index > 0 ? olderReserve : 0,
				)
			}
		},
		forceFlush: () => inner.forceFlush(),
		shutdown: () => inner.shutdown(),
	}
}
