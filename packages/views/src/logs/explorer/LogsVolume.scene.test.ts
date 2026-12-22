// A failed volume read names itself and offers Try again.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { toLoadFailure } from "../../data/load-failure"
import { ResolveThemeColors } from "../../kit/charts/ChartEnv"
import { FIXTURE_WINDOW } from "../fixtures"
import { RefreshLogs } from "../queries"
import { LogsVolume, VOLUME_THEME_TOKENS } from "./LogsVolume"

const PROPS = {
	scope: "org_parity",
	query: {},
	window: FIXTURE_WINDOW,
	pinnedNamespace: null,
	timeZone: "UTC",
	mainFailure: null,
	canSelectRange: false,
}

it("a failed volume read offers Try again, which reads the logs again", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(LogsVolume, PROPS)
					s.expectMount(ResolveThemeColors({ tokens: VOLUME_THEME_TOKENS }))
						.loadFailed("volume", toLoadFailure(new Error("boom")))
						.expect(Locator.text("Couldn't load log volume"))
						.toExist()
						.click(HtmlLocator.role("button", { name: "Try again" }))
						.resolve(RefreshLogs, Component.noop)
				}),
			),
		),
	).resolves.toBeUndefined())
