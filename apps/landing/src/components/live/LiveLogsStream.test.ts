// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { LogsStream, LogsStreamEvents, LogsStreamMessage } from "@maple/views/kit/logs/LogsStream"
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import renderer from "../../effect-island/server"
import { LANDING_STREAM_PROPS, LiveLogsStream } from "./LiveLogsStream"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const inspecting = (isInspecting: boolean) =>
	LogsStreamEvents.ChangedInspecting({ isInspecting, isScrolledAway: false })

describe("Logs stream island", () => {
	it("renders every example log with its severity before the browser mounts", async () => {
		const { html } = await renderer.renderToStaticMarkup(LiveLogsStream, {})

		expect(html).toContain("card declined: insufficient_funds")
		expect(html).toContain("POST /api/feedback 201")
		expect(html).toContain("ERROR")
		expect(html).toContain("16 logs")
	})

	it("expands a clicked row in place, and a second click folds it, since the landing has no log page", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(LogsStream, LANDING_STREAM_PROPS)
				s.send(LogsStreamMessage.ClickedRow({ index: 3 })).emitted(inspecting(true))
				assert.deepStrictEqual(s.model.expandedRows, [3])
				s.send(LogsStreamMessage.ClickedRow({ index: 3 })).emitted(inspecting(false))
				assert.deepStrictEqual(s.model.expandedRows, [])
			}),
		))

	it("keeps an expanded row open when its Details button is clicked", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(LogsStream, LANDING_STREAM_PROPS)
				s.send(LogsStreamMessage.ClickedRow({ index: 3 })).emitted(inspecting(true))
				s.send(LogsStreamMessage.ClickedDetails({ index: 3 }))
				assert.deepStrictEqual(s.model.expandedRows, [3])
			}),
		))
})
