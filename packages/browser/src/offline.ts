// The eager half of the offline queue: span batches the exporter gave up on
// (after its own retries) are handed to the deferred chunk, which stores them
// and sends them again once the browser is back online.
import { currentConsentGrant } from "@maple/browser-session"
import type { ReadableSpan } from "./sdk/span"

type SpanStash = (spans: ReadableSpan[]) => void

/** Failed batches held until the deferred chunk lands. */
const MAX_HELD = 20

let stash: SpanStash | undefined
let held: ReadableSpan[][] = []

/** Attach the deferred chunk's stash, or detach it on shutdown, dropping what is held: it belongs to that session. */
export function attachSpanStash(next: SpanStash | undefined): void {
	stash = next
	if (!next) {
		held = []
		return
	}
	const pending = held
	held = []
	const grant = currentConsentGrant()
	for (const spans of pending) if (grant?.has(spans)) next(spans)
}

export function stashSpans(spans: ReadableSpan[]): void {
	if (stash) return stash(spans)
	currentConsentGrant()?.add(spans)
	held.push(spans)
	if (held.length > MAX_HELD) held.shift()
}

/** Test seam. */
export function resetOfflineForTests(): void {
	stash = undefined
	held = []
}
