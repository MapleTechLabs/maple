// The eager half of the logs pipeline. Records queue here, stamped and linked
// to the active span at emit time, until the deferred chunk attaches the
// logger provider that exports them.
import { currentConsentGrant, readSessionSink } from "@maple/browser-session"
import type { LogAttributeValue, SignalLogRecord, SpanLink } from "@maple/sdk-core"
import { context, trace } from "@opentelemetry/api"

export type { LogAttributeValue } from "@maple/sdk-core"
export { Severity } from "@maple/sdk-core"

export interface QueuedLogRecord extends SignalLogRecord {
	readonly timestamp: number
	readonly attributes: Readonly<Record<string, LogAttributeValue>>
	readonly link: SpanLink | undefined
}

type LogSink = (record: QueuedLogRecord) => void

/** Held until the deferred chunk lands; beyond this, a page logging in a loop drops the oldest. */
const MAX_QUEUED = 200

let queue: QueuedLogRecord[] = []
let sink: LogSink | undefined
let getUserId: () => string | undefined = () => undefined

/** The session and user as they are now; empty before `init()`. */
function sessionAttributes(): Record<string, string> {
	const sessionId = readSessionSink()?.sessionId
	const userId = getUserId()
	return {
		...(sessionId !== undefined ? { "session.id": sessionId } : undefined),
		...(userId !== undefined ? { "user.id": userId } : undefined),
	}
}

export function emitLog(record: SignalLogRecord): void {
	const grant = currentConsentGrant()
	if (!grant) return
	const queued: QueuedLogRecord = {
		...record,
		attributes: { ...record.attributes, ...sessionAttributes() },
		timestamp: record.timestamp ?? Date.now(),
		link: record.link ?? trace.getSpanContext(context.active()),
	}
	if (sink) {
		sink(queued)
		return
	}
	grant.add(queued)
	queue.push(queued)
	if (queue.length > MAX_QUEUED) queue.shift()
}

/** Queued records whose user is settled, signed out included: a later `identify()` is not theirs. */
const claimed = new WeakSet<QueuedLogRecord>()

/** Called when a second `identify()` lands before `init()`: what is queued belongs to the user before it. */
export function claimQueuedLogs(userId: string | undefined): void {
	for (const record of queue) {
		if (claimed.has(record)) continue
		claimed.add(record)
		if (userId !== undefined)
			Object.assign(record.attributes, { "user.id": userId, ...record.attributes })
	}
}

/**
 * Called by `init()` once the session is known: where `user.id` comes from. Records already queued were
 * logged before there was a session, so they get this one (in place: the consent grant holds the objects).
 */
export function setLogIdentity(read: () => string | undefined): void {
	getUserId = read
	claimQueuedLogs(read())
	const sessionId = readSessionSink()?.sessionId
	if (sessionId === undefined) return
	for (const record of queue)
		Object.assign(record.attributes, { "session.id": sessionId, ...record.attributes })
}

/** Called by the deferred chunk: drains the queue into `next`, then sends straight to it. */
export function attachLogSink(next: LogSink): void {
	sink = next
	const pending = queue
	queue = []
	const grant = currentConsentGrant()
	for (const record of pending) if (grant?.has(record)) next(record)
}

export function detachLogSink(): void {
	sink = undefined
	getUserId = () => undefined
}

/** Test seam. */
export function resetLogsForTests(): void {
	queue = []
	detachLogSink()
}
