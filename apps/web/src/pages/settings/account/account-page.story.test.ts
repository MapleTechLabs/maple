// /account's one gate: Clerk mode. The page holds no permission check (every tab is the signed-in
// user's own state), so its access test is the self-hosted redirect.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { CloseRailSheet, Navigate } from "../../../app-requests"
import { AccountPageMessage as Msg, makeAccountPage, ReadAccountClock } from "./AccountPage"
import { accountFixtureProps, seededAccountTabs } from "./fixtures"
import { NOW } from "./fixture-account"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args
const props = accountFixtureProps("org_acme", { tab: "password" })

describe("/account page", () => {
	it("with Clerk the page reads its clock, and a tab in the rail is a navigation", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(makeAccountPage(seededAccountTabs(), NOW, true), props)
					s.expectExact(ReadAccountClock)
					s.resolve(ReadAccountClock, Msg.ReadClock({ nowMs: NOW + 1 }))
					expect(s.model.nowMs).toBe(NOW + 1)
					s.send(Msg.ClickedTab({ tab: "sessions" })).expectExact(Navigate, CloseRailSheet)
					expect(argsOf(s)).toEqual({ url: "/account?tab=sessions", isReplace: false })
					s.resolve(Navigate, Component.noop).resolve(CloseRailSheet, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
