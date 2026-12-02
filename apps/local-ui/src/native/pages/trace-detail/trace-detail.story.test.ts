// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local trace detail page's own behaviour, ported from the Foldkit page's scene tests: the
// trace read, Escape and the tabs in the hash, a Logs-tab row opening the log sheet (and a log
// that can no longer be read refreshing the panel), and the sheet closing once the hash moves on.
import { Component } from "@effect/ui"
import { SpanId } from "@maple/domain"
import { Story } from "@effect/ui/testing"
import { FIXTURE_TRACE_ID, SMALL_TRACE, spanIdOf } from "@maple/views/fixtures/trace-fixture"
import type { LogRecord } from "@maple/views/ui/logs/log-row-view"
import { Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate } from "../../requests"
import { hashOf, LocalTraceDetailMessage, ReadSpanLog } from "./def"
import { detailProps } from "./fixtures"
import { LocalTraceDetailPageNoDeps } from "./LocalTraceDetailPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const SPAN = spanIdOf("a")

const LOG: LogRecord = {
	timestamp: "2026-10-01T11:43:32.411Z",
	exactTimestamp: "2026-10-01 11:43:32.411000000",
	recordIdentity: "log-1",
	severityText: "INFO",
	severityNumber: 9,
	serviceName: "storefront",
	body: "charged card",
	traceId: FIXTURE_TRACE_ID,
	spanId: Schema.decodeSync(SpanId)(SPAN),
	logAttributes: {},
	resourceAttributes: {},
}

const opened = (search = `view=waterfall&spanId=${SPAN}`) =>
	Effect.gen(function* () {
		const s = yield* Story.make(LocalTraceDetailPageNoDeps, detailProps(search))
		s.loaded("trace", Option.some(SMALL_TRACE))
		return s
	})

const navigatedTo = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => s.pending[0]?.command.args

describe("local trace detail", () => {
	it("entry asks for the trace's spans", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(LocalTraceDetailPageNoDeps, detailProps())
				assert.deepStrictEqual(s.queryInfo[0]?.args, { traceId: FIXTURE_TRACE_ID, apiBase: "" })
				s.keepPending("trace")
			}),
		))

	it("Escape with a panel open drops the span from the hash", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(LocalTraceDetailMessage.PressedEscape()).expectExact(Navigate)
				assert.deepStrictEqual(navigatedTo(s), {
					hash: `#/traces/${FIXTURE_TRACE_ID}?view=waterfall`,
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("a tab goes in the hash; the timeline is the default and leaves it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened("")
				s.send(LocalTraceDetailMessage.SelectedTab({ value: "flow" })).expectExact(Navigate)
				assert.deepStrictEqual(navigatedTo(s), {
					hash: `#/traces/${FIXTURE_TRACE_ID}?view=flow`,
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
				s.send(LocalTraceDetailMessage.SelectedTab({ value: "timeline" })).expectNone()
			}),
		))

	it("a row of the span's Logs tab opens the log sheet on that log", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(LocalTraceDetailMessage.RequestedLog({ key: "log-1" })).expectExact(ReadSpanLog)
				assert.deepInclude(s.pending[0]?.command.args, { spanId: SPAN, key: "log-1" })
				s.resolve(ReadSpanLog, LOG)
				assert.strictEqual(s.model.sheetLog?.recordIdentity, "log-1")
				assert.isTrue(s.model.isSheetOpen)
				assert.strictEqual(s.model.sheetHash, hashOf(detailProps(`view=waterfall&spanId=${SPAN}`)))
			}),
		))

	it("a clicked log that can no longer be read refreshes the span's reads", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(LocalTraceDetailMessage.RequestedLog({ key: "gone" })).expectExact(ReadSpanLog)
				s.resolve(ReadSpanLog, null)
				assert.strictEqual(s.model.refreshVersion, 1)
				assert.isFalse(s.model.isSheetOpen)
			}),
		))
})
