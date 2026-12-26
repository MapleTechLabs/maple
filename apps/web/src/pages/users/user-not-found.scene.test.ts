import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { USERS_NOW } from "./fixture-week"
import { userDetailFixtureProps } from "./fixtures"
import { UserDetailPageNoDeps } from "./UserDetailPage"

const NOBODY = {
	profile: null,
	activity: { sessions: [], events: [], mcpSessions: [], activity: [] },
	issues: { issues: [], attributed: true },
}
const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-08 00:00:00" }

/** Where the not-found page's way out leads, for a user no signal carries in this scope. */
const wayOut = (name: string, href: string, search: { namespace?: string }, pin: string | null = null) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					UserDetailPageNoDeps,
					userDetailFixtureProps("org_story", "ada", search, pin),
				)
				s.given(
					{ refreshVersion: 0, isReloading: false, showsOlder: false },
					{ window: { window: WINDOW, nowMs: USERS_NOW }, overview: NOBODY },
				)
				s.keepPending("calendar")
				s.expect(HtmlLocator.role("link", { name })).toHaveAttribute("href", href)
			}),
		),
	)

it("a user missing from one namespace can be looked up in all of them", async () => {
	await expect(
		wayOut("Look in every namespace", "/users/ada", { namespace: "checkout" }),
	).resolves.toBeUndefined()
	await expect(wayOut("All users", "/users", {})).resolves.toBeUndefined()
	await expect(wayOut("All users", "/users", {}, "checkout")).resolves.toBeUndefined()
})
