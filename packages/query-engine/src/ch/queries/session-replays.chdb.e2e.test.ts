// Real ClickHouse (chDB) check of the error count beside an event match: an SDK that stores
// ErrorCount 0 still recorded its errors as events.
import { assert, describe, layer } from "@effect/vitest"
import { Array as Arr, DateTime, Effect } from "effect"
import { OrgId } from "@maple/domain"
import { compile } from "@maple-dev/effect-orm/clickhouse"
import {
	ChdbEngine,
	chDateTime64,
	chdbEnabled,
	chdbEngineLayer,
	quote,
} from "../../runtime/chdb-oracle-test-support"
import { sessionReplaysListQuery, type SessionReplaysListOpts } from "./session-replays"

const ORG_ID = OrgId.make("org_session_errors")
const OTHER_ORG_ID = OrgId.make("org_session_errors_other")
const START = DateTime.subtract(DateTime.startOf(DateTime.nowUnsafe(), "day"), { days: 1 })
const at = chDateTime64(DateTime.toEpochMillis(DateTime.add(START, { minutes: 5 })))

const row = (values: ReadonlyArray<string | number>) =>
	`(${Arr.join(
		Arr.map(values, (value) => (typeof value === "number" ? String(value) : quote(value))),
		", ",
	)})`

describe.skipIf(!chdbEnabled)("sessionReplaysListQuery event matches (chDB E2E)", () => {
	layer(chdbEngineLayer, { timeout: "30 seconds" })("recorded errors", (it) => {
		it.effect("are counted over the session with eventSessionHasError, else among the matches", () =>
			Effect.gen(function* () {
				const engine = yield* ChdbEngine
				yield* engine.reset
				const sessions = [
					[ORG_ID, "both"],
					[ORG_ID, "only_500"],
					[ORG_ID, "only_error"],
				]
				yield* engine.exec(
					`INSERT INTO session_replays (OrgId, SessionId, StartTime, Version, ErrorCount) VALUES ${Arr.join(
						Arr.map(sessions, ([org = "", id = ""]) => row([org, id, at, 1, 0])),
						", ",
					)}`,
				)
				const events = [
					[ORG_ID, "both", "network", 500],
					[ORG_ID, "both", "network", 503],
					[ORG_ID, "both", "network", 200],
					[ORG_ID, "both", "error", 0],
					[ORG_ID, "both", "error", 0],
					[ORG_ID, "both", "error", 0],
					[ORG_ID, "only_500", "network", 500],
					[OTHER_ORG_ID, "only_500", "error", 0],
					[ORG_ID, "only_error", "error", 0],
				]
				yield* engine.exec(
					`INSERT INTO session_events (OrgId, SessionId, Timestamp, Type, NetStatus) VALUES ${Arr.join(
						Arr.map(events, ([org = "", id = "", type = "", status = 0]) =>
							row([org, id, at, type, status]),
						),
						", ",
					)}`,
				)
				const run = (opts: SessionReplaysListOpts) =>
					Effect.gen(function* () {
						const compiled = yield* compile(sessionReplaysListQuery(opts), {
							orgId: ORG_ID,
							startTime: START,
							endTime: DateTime.add(START, { hours: 1 }),
						})
						const rows = yield* compiled.decodeRows(yield* engine.query(compiled.sql))
						return Arr.map(rows, (session) => [
							session.sessionId,
							session.matchCount,
							session.errorEventCount,
						])
					})
				assert.deepStrictEqual(yield* run({ eventMinStatus: 500, eventSessionHasError: true }), [
					["both", 2, 3],
				])
				assert.deepStrictEqual(yield* run({ eventSessionHasError: true }), [
					["only_error", 1, 1],
					["both", 3, 3],
				])
				assert.deepStrictEqual(yield* run({ eventType: "error" }), [
					["only_error", 1, 1],
					["both", 3, 3],
				])
			}),
		)
	})
})
