// Local `/logs`' own behaviour, ported from the Foldkit page's scene tests: the window around the
// clock, the hash each action writes, Refresh, presence and the sheet. The explorer pieces' own
// behaviour (rail search box, stream rows and keys, patterns toggle) is tested in
// `packages/views/src/logs/explorer` and `packages/views/src/kit/logs`.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { SpanId, TraceId } from "@maple/domain"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"

import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange } from "../../lib/time"
import { traceHash } from "../../lib/log-sheet"
import { Navigate } from "../../requests"
import { LocalLogsMessage } from "./def"
import { FIXTURE_ANCHOR_MS, fixtureProps } from "./fixtures"
import { LocalLogsPageNoDeps } from "./LocalLogsPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof LocalLogsPageNoDeps>

/** The page entered at `#/logs?<search>`; the reads stay out unless a test answers them. */
const entered = (search = "") =>
	Effect.gen(function* () {
		const s = yield* Story.make(LocalLogsPageNoDeps, fixtureProps(search))
		s.keepPending("window").keepPending("features")
		return s
	})

/** The window answered at the fixture anchor: the explorer's reads start under it. */
const windowed = (s: Steps, range = "12h") =>
	s
		.loaded("window", { window: boundsForRange(range, FIXTURE_ANCHOR_MS), anchorMs: FIXTURE_ANCHOR_MS })
		.keepPending("list")
		.keepPending("facets")

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

/** A query's current args by name; `undefined` while it reads nothing. */
const argsOf = (s: Steps, name: string) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The pending command's args by key, resolved. */
const takeArgs = (s: Steps, command: { readonly key: string }) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === command.key))?.command.args

describe("local logs", () => {
	it("entry reads the hash's range around the clock; the reads start under that window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered("range=1h")
				assert.deepStrictEqual(argsOf(s, "window"), { range: "1h", refreshVersion: 0 })
				assert.strictEqual(argsOf(s, "facets"), undefined)
				windowed(s, "1h")
				assert.deepInclude(argsOf(s, "list"), {
					scope: LOCAL_ORG_ID,
					...boundsForRange("1h", FIXTURE_ANCHOR_MS),
				})
			}),
		))

	it("Patterns writes its mode into the hash, and List takes it out", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(LocalLogsMessage.ChangedQuery({ query: { mode: "patterns" } })).expectExact(Navigate)
				assert.deepInclude(takeArgs(s, Navigate), { hash: "#/logs?mode=patterns" })
				s.resolve(Navigate, Component.noop)
				const p = yield* entered("mode=patterns")
				p.send(LocalLogsMessage.ChangedQuery({ query: {} })).expectExact(Navigate)
				assert.deepInclude(takeArgs(p, Navigate), { hash: "#/logs" })
				p.resolve(Navigate, Component.noop)
			}),
		))

	it("a trace link opens Local's trace page with the log's span selected", () => {
		assert.strictEqual(
			traceHash(TraceId.make("4bf92f3577b34da6a3ce929d0e0e4736"), SpanId.make("00f067aa0ba902b7")),
			"#/traces/4bf92f3577b34da6a3ce929d0e0e4736?spanId=00f067aa0ba902b7",
		)
	})
})
