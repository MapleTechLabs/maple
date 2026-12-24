import { Effect } from "effect"
import { Component } from "effect/ui"
import { expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { HubMessage as Msg } from "./messages"
import { run, story } from "./scene"
import { ENGINEER, LOADED } from "./states"

// Only a navigation re-reads the URL, and the panel is drawn from it: a bare `pushState` opened nothing.
it("opens the new-silence panel with a navigation, and closes it in the same history entry", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const closed = yield* story({ ...LOADED, grants: ENGINEER, at: { tab: "silences" } })
				closed.send(Msg.ClickedNewSilence())
				closed.expectExact(Navigate.make({ url: "/alerts/silences?sheet=silence", isReplace: false }))
				closed.resolve(Navigate, Component.noop)

				const open = yield* story({
					...LOADED,
					grants: ENGINEER,
					at: { tab: "silences", sheet: "silence" },
				})
				open.send(Msg.ClosedSilenceDialog())
				open.expectExact(Navigate.make({ url: "/alerts/silences", isReplace: true }))
				open.resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})
