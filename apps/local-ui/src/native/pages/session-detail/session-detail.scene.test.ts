// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local session page, as the Foldkit `page/session-detail/session-detail.scene.test.ts` drove
// it: the reads on entry, traces only for a session that lists some, Back, the root's clock,
// copying the id and Refresh.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { componentHtml } from "@maple/views/parity/render"
import { CopyButtonMessage, WaitCopyStatus, WriteClipboard } from "@maple/views/kit/CopyButton"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { snapToMinute } from "../../../lib/time"
import { GoBack, RefetchedInPlace } from "../../requests"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import { CompleteSessionDetailReloadSpin, LocalSessionDetailMessage, RefreshSessionDetail } from "./def"
import { ACTIVE_DETAIL, FIXTURE_DETAIL, localSessionDetailFixtureLayer, SESSION_ID } from "./detail-fixtures"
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

describe("local session detail", () => {
	it("entry asks for the session and its transcript at once, the traces only once it lists some", () =>
		scene(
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
		))

	it("a session with no traces never asks for them", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("detail", ACTIVE_DETAIL).loaded("transcript", [])
				assert.strictEqual(argsOf(s, "traces"), undefined)
				s.expect(Locator.text("No backend traces correlated")).toExist()
			}),
		))

	it("a missing session says so, and Back opens the list without the detail-only params", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("range=1h&spanId=abc&view=x")
				s.loaded("detail", null).keepPending("transcript")
				s.expect(Locator.text("Session not found.")).toExist()
				s.click(HtmlLocator.role("button", { name: "Sessions" })).expectExact(GoBack)
				assert.deepStrictEqual(s.pending[0]?.command.args, { fallbackHash: "#/sessions?range=1h" })
				s.resolve(GoBack, Component.noop)
			}),
		))

	it("the start time reads the root's newer clock", async () => {
		// The page's own clock read would say 5m; the root's newer clock wins.
		const html = await componentHtml(
			LocalSessionDetailPageNoDeps,
			{ context: testContext(`/sessions/${SESSION_ID}`, "", { clockMs: TEST_NOW_MS + 20 * 60_000 }) },
			localSessionDetailFixtureLayer({ detail: { value: ACTIVE_DETAIL }, transcript: { value: [] } }),
		)
		assert.match(html, />25m ago</)
	})

	it("the id's copy button writes the id, then says so for a while", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("detail", ACTIVE_DETAIL).loaded("transcript", [])
				s.click(HtmlLocator.role("button", { name: /Copy session id/i })).expectExact(WriteClipboard)
				assert.deepStrictEqual(s.pending[0]?.command.args, { text: SESSION_ID, generation: 1 })
				s.resolve(WriteClipboard, CopyButtonMessage.SucceededWriteClipboard({ generation: 1 }))
				s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 1 }))
			}),
		))

	it("Refresh refetches every read and tells the root", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("detail", ACTIVE_DETAIL).loaded("transcript", [])
				s.click(HtmlLocator.role("button", { name: "Reload" })).expectExact(
					RefreshSessionDetail,
					RefetchedInPlace,
					CompleteSessionDetailReloadSpin,
				)
				assert.deepInclude(argsOf(s, "clock"), { refreshVersion: 1 })
				s.resolve(RefreshSessionDetail, Component.noop)
				s.resolve(RefetchedInPlace, Component.noop)
				s.resolve(
					CompleteSessionDetailReloadSpin,
					LocalSessionDetailMessage.CompletedReloadSpin({ version: 1 }),
				)
				s.keepPending("clock")
			}),
		))
})
