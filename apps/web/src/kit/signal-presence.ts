// Signal presence: which telemetry signals the org has sent.
// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import { Query } from "effect/ui"
import { Number as Num, Clock, DateTime, Effect, Option, Schema, Array as Arr, Record as Rec } from "effect"
import { LoadFailure, settled, toLoadFailure } from "@maple/views/data/load-failure"
import { readQuery } from "../queries/define"
import { type SignalPresence, SignalPresences, UNKNOWN_PRESENCE } from "@maple/views/data/signal-presence"
import { MapleApiV2Client } from "../platform/api-clients"

/** `GET /v2/telemetry_signals`, by signal kind. */
const fetchSignalPresences = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	const response = yield* client.telemetrySignals.retrieve()
	return Rec.fromEntries(
		Arr.map(response.signals, (entry): readonly [string, SignalPresence] => [
			entry.signal,
			entry.status === "unknown"
				? UNKNOWN_PRESENCE
				: {
						status: entry.status,
						lastSeenMs:
							entry.last_seen === null
								? null
								: Option.getOrNull(
										Option.map(DateTime.make(entry.last_seen), DateTime.toEpochMillis),
									),
					},
		]),
	)
})

/** Presence is reused within one bucket only, so "absent" expires however often it is read. */
const PRESENCE_BUCKET_MS = 30_000

/** The org's presence for the 30 s bucket `nowMs` falls in: one query entry per org and bucket. */
export class GetSignalPresences extends Query.Service<GetSignalPresences>()("maple/GetSignalPresences", {
	args: { orgId: Schema.String, bucket: Schema.Number },
	success: SignalPresences,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(() => Effect.mapError(fetchSignalPresences, toLoadFailure))
}

/**
 * The org's presence through the query cache: pages request it at init, so navigating between them
 * within a 30 s bucket reuses one read. A page's Command maps the Result into its Message.
 */
export const loadSignalPresences = (orgId: string) =>
	Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
		readQuery(GetSignalPresences, { orgId, bucket: floor(Num.divideUnsafe(nowMs, PRESENCE_BUCKET_MS)) }),
	).pipe(settled)
