import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/testing/render"
import { CopyButtonMessage, WaitCopyStatus, WriteClipboard } from "@maple/views/kit/CopyButton"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, it } from "vitest"
import { snapToMinute } from "../../lib/time"

import { TEST_NOW_MS, testContext } from "../../testing/context"

import { TRANSCRIPT_LIMIT } from "./def"
import {
	ACTIVE_DETAIL,
	FIXTURE_DETAIL,
	FIXTURE_TRACES,
	FIXTURE_TRANSCRIPT,
	localSessionDetailFixtureLayer,
	SESSION_ID,
} from "./detail-fixtures"
import { LocalSessionDetailPageNoDeps } from "./LocalSessionDetailPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const CLOCK = {
	window: { startTime: "", endTime: "" },
	anchorMs: snapToMinute(TEST_NOW_MS),
	nowMs: TEST_NOW_MS,
}

/** The page on `/sessions/<id>?<search>`, its clock read. */
const opened = (search = "") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalSessionDetailPageNoDeps, {
			context: testContext(`/sessions/${SESSION_ID}`, search),
		})
		s.loaded("clock", CLOCK)
		return s
	})

it("local session detail", async () => {
	// entry asks for the session and its transcript at once, the traces only once it lists some
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			assert.deepStrictEqual(argsOf(s, "detail"), { sessionId: SESSION_ID, apiBase: "" })
			assert.deepStrictEqual(argsOf(s, "transcript"), { sessionId: SESSION_ID, apiBase: "" })
			assert.strictEqual(argsOf(s, "traces"), undefined)
			s.loaded("detail", FIXTURE_DETAIL).keepPending("transcript")
			assert.deepStrictEqual(argsOf(s, "traces"), {
				traceIds: FIXTURE_DETAIL.traceIds,
				apiBase: "",
			})
			s.keepPending("traces")
		}),
	)

	// a session with no traces never asks for them
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.loaded("detail", ACTIVE_DETAIL).loaded("transcript", [])
			assert.strictEqual(argsOf(s, "traces"), undefined)
			s.expect(Locator.text("No backend traces correlated")).toExist()
		}),
	)

	// a transcript that reaches the read's limit says it stops there
	await scene(
		Effect.gen(function* () {
			const first = FIXTURE_TRANSCRIPT[0]
			assert.isDefined(first)
			const events = Arr.makeBy(TRANSCRIPT_LIMIT, (seq) => ({ ...first, seq }))
			const cut = Locator.text("Only the first 1,000 events are shown.")
			const full = yield* opened()
			full.loaded("detail", ACTIVE_DETAIL).loaded("transcript", events)
			full.expect(cut).toExist()
			const whole = yield* opened()
			whole.loaded("detail", ACTIVE_DETAIL).loaded("transcript", Arr.take(events, 3))
			whole.expect(cut).toBeAbsent()
		}),
	)

	// the start time reads the root's newer clock
	// The page's own clock read would say 5m; the root's newer clock wins.
	const html = await componentHtml(
		LocalSessionDetailPageNoDeps,
		{ context: testContext(`/sessions/${SESSION_ID}`, "", { clockMs: TEST_NOW_MS + 20 * 60_000 }) },
		localSessionDetailFixtureLayer({ detail: { value: ACTIVE_DETAIL }, transcript: { value: [] } }),
	)
	assert.match(html, />25m ago</)

	// the id's copy button writes the id, then says so for a while
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.loaded("detail", ACTIVE_DETAIL).loaded("transcript", [])
			s.click(HtmlLocator.role("button", { name: /Copy session id/i })).expectExact(WriteClipboard)
			assert.deepStrictEqual(s.pending[0]?.command.args, { text: SESSION_ID, generation: 1 })
			s.resolve(WriteClipboard, CopyButtonMessage.SucceededWriteClipboard({ generation: 1 }))
			s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 1 }))
		}),
	)

	// linked traces the read did not return are counted under the list
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.loaded("detail", FIXTURE_DETAIL).loaded("transcript", [])
			s.loaded("traces", FIXTURE_TRACES.slice(0, 1))
			s.expect(Locator.text("1 more linked trace not shown.")).toExist()
		}),
	)

	// a failed correlated traces read renders ErrorState instead of an empty list
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.loaded("detail", FIXTURE_DETAIL).loaded("transcript", [])
			s.loadFailed("traces", toLoadFailure(new Error("boom")))
			s.expect(Locator.text("Couldn't load correlated traces")).toExist()
		}),
	)
})
