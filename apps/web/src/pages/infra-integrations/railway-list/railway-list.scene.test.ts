import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, it } from "vitest"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshRailwayStatus } from "../../../queries/railway"
import { NOW } from "./fixture-data"
import { RailwayListPageNoDeps } from "./RailwayListPage"

it("offers a status retry when the Railway integration fails to load", async () => {
	await expect(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(RailwayListPageNoDeps, {
				search: {},
				context: fixtureNativeContext({ orgId: "org_acme", timeZone: "UTC" }),
				media: DESKTOP_MEDIA,
			})
			s.loaded("window", {
				window: { startTime: "2026-10-23 06:00:00", endTime: "2026-10-23 12:00:00" },
				nowMs: NOW,
				locale: "en-US",
			})
			s.loadFailed("status", toLoadFailure(new Error("boom")))
			s.expect(Locator.text("Couldn't load the Railway integration")).toHaveCount(1)
			s.click(HtmlLocator.role("button", { name: "Try again" }))
				.expectHas(RefreshRailwayStatus)
				.resolve(RefreshRailwayStatus, Component.noop)
		}).pipe(Effect.scoped, Effect.runPromise),
	).resolves.toBeUndefined()
})
