import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshRailwayStatus } from "../../../queries/railway"
import { NOW, SERVICES, status } from "./fixture-data"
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

it("keeps the clicked order in the URL", async () => {
	await expect(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(RailwayListPageNoDeps, {
				search: { q: "a", sortBy: "displayName", sortDir: "asc" },
				context: fixtureNativeContext({ orgId: "org_acme", timeZone: "UTC" }),
				media: DESKTOP_MEDIA,
			})
			s.loaded("window", {
				window: { startTime: "2026-10-23 06:00:00", endTime: "2026-10-23 12:00:00" },
				nowMs: NOW,
				locale: "en-US",
			})
			s.loaded("status", status())
			s.loaded("services", SERVICES)
			s.click(HtmlLocator.role("button", { name: "Service" }))
				.expectExact(
					Navigate.make({
						url: "/infra/railway?q=a&sortBy=displayName&sortDir=desc",
						isReplace: false,
					}),
				)
				.resolve(Navigate, Component.noop)
			// The default order leaves the URL.
			s.click(HtmlLocator.role("button", { name: "Memory" }))
				.expectExact(Navigate.make({ url: "/infra/railway?q=a", isReplace: false }))
				.resolve(Navigate, Component.noop)
		}).pipe(Effect.scoped, Effect.runPromise),
	).resolves.toBeUndefined()
})
