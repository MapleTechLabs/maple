/** What the MCP session views compute from a read, framework free. */
import { floor } from "@maple/math"
import type { McpSessionItem, McpSessionRequestItem } from "@maple/domain/http"
import { Number as Num, Array as Arr, Option, Order } from "effect"

/** Who a session's row names: `user.name`/`user.email`, else the id, else `anonymous`. */
export const sessionUserLabel = (user: string | null, userName: string | null): string =>
	userName ?? user ?? "anonymous"

/** The median session length, first request to last; none without sessions. */
export const medianLengthMs = (sessions: ReadonlyArray<McpSessionItem>): number | undefined => {
	const lengths = Arr.sort(
		Arr.map(sessions, (row) => Num.subtract(row.lastSeenMs, row.firstSeenMs)),
		Order.Number,
	)
	const middle = floor(Num.divideUnsafe(lengths.length, 2))
	return lengths.length === 0
		? undefined
		: Num.remainder(lengths.length, 2) === 1
			? lengths[middle]
			: Num.divideUnsafe(Num.sum(lengths[Num.decrement(middle)] ?? 0, lengths[middle] ?? 0), 2)
}

/** The session's tool calls, its other requests (`initialize`, `tools/list`) left out. */
export const sessionCalls = (
	requests: ReadonlyArray<McpSessionRequestItem>,
): ReadonlyArray<McpSessionRequestItem> => Arr.filter(requests, (row) => row.method === "tools/call")

/** First request to last, as the sessions list measures it. */
export const sessionLengthMs = (requests: ReadonlyArray<McpSessionRequestItem>): number =>
	Num.subtract(
		Option.getOrElse(
			Option.map(Arr.last(requests), (last) => last.timeMs),
			() => 0,
		),
		requests[0]?.timeMs ?? 0,
	)

/** The most first; ties keep their first-seen order. */
const mostFirst = <A>(count: (entry: A) => number) => Order.flip(Order.mapInput(Order.Number, count))

/** The Agent Sessions behind the requests, the most requests first. */
export const linkedAgentSessions = (
	requests: ReadonlyArray<McpSessionRequestItem>,
): ReadonlyArray<Readonly<{ sessionId: string; requests: number }>> => {
	const counts = Arr.reduce(requests, new Map<string, number>(), (acc, row) =>
		row.agentSessionId === null
			? acc
			: new Map(acc).set(row.agentSessionId, Num.increment(acc.get(row.agentSessionId) ?? 0)),
	)
	return Arr.sort(
		Arr.map([...counts], ([sessionId, count]) => ({ sessionId, requests: count })),
		mostFirst((entry: Readonly<{ requests: number }>) => entry.requests),
	)
}

export type SessionTool = Readonly<{ tool: string | null; calls: number; errors: number; durationNs: number }>

/** Per tool across the session's calls: calls, failures and the time spent in it. `null` is a call naming no tool. */
export const sessionToolsOf = (
	requests: ReadonlyArray<McpSessionRequestItem>,
): ReadonlyArray<SessionTool> => {
	const tools = Arr.reduce(sessionCalls(requests), new Map<string | null, SessionTool>(), (acc, row) => {
		const entry = acc.get(row.tool) ?? { tool: row.tool, calls: 0, errors: 0, durationNs: 0 }
		return new Map(acc).set(row.tool, {
			tool: row.tool,
			calls: Num.increment(entry.calls),
			errors: Num.sum(entry.errors, row.errorType === null ? 0 : 1),
			durationNs: Num.sum(entry.durationNs, row.durationNs),
		})
	})
	return Arr.sort(
		[...tools.values()],
		mostFirst((entry: SessionTool) => entry.calls),
	)
}
