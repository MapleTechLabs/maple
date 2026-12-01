// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { encodeLogKey } from "@maple/views/lib/log-key"
import { FIXTURE_ERROR_LOG, fixtureLog } from "@maple/views/logs/fixtures"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate, ShowToast } from "../../app-requests"
import { logPageFixtureProps } from "./fixtures"
import { LogPageMessage, LogPageNoDeps, RetryLog } from "./LogPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The page entered on the error log, its read answered. */
const entered = Effect.gen(function* () {
	const s = yield* Story.make(LogPageNoDeps, logPageFixtureProps(encodeLogKey(FIXTURE_ERROR_LOG)))
	s.loaded("log", FIXTURE_ERROR_LOG)
	return s
})

describe("log page", () => {
	it("opens a log picked from the trace or the context on its own page", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				const picked = fixtureLog(4)
				s.send(LogPageMessage.SelectedLogInPanels({ log: picked })).expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					url: `/logs/${encodeLogKey(picked)}`,
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("toasts each copy from the panels, by what was copied", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(LogPageMessage.CopiedInPanels({ label: "Log JSON", isOk: true })).expectExact(
					ShowToast,
				)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "success",
					title: "Log JSON copied",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
				// The panels name what they copied mid-sentence; the toast title is sentence case.
				s.send(LogPageMessage.CopiedInPanels({ label: "message", isOk: true })).expectExact(ShowToast)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "success",
					title: "Message copied",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
				s.send(
					LogPageMessage.CopiedInPanels({ label: "error as an AI prompt", isOk: true }),
				).expectExact(ShowToast)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "success",
					title: "Error as an AI prompt copied",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
				s.send(LogPageMessage.CopiedInPanels({ label: undefined, isOk: false })).expectExact(
					ShowToast,
				)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "error",
					title: "Couldn't copy",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("reads the log again on Try again", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(LogPageMessage.ClickedRetry()).expectExact(RetryLog)
				assert.strictEqual(s.pending[0]?.command.name, "logs/RetryLog")
				s.resolve(RetryLog, Component.noop)
			}),
		))
})
