import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { fixtureUser } from "./fixture-api"
import { USER_DETAIL, USERS_NOW } from "./fixture-week"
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
					{ refreshVersion: 0, isReloading: false, olderFrom: null },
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
	await expect(wayOut("All users", "/users?view=people", {})).resolves.toBeUndefined()
	await expect(wayOut("All users", "/users?view=people", {}, "checkout")).resolves.toBeUndefined()
})

it("an empty timeline that stopped early still offers the older hours", async () => {
	const { profile, issues } = fixtureUser(USER_DETAIL)
	const activity = { ...NOBODY.activity, olderThan: "2026-10-07 14:00:00" }
	await expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						UserDetailPageNoDeps,
						userDetailFixtureProps("org_story", "ada", {}),
					)
					s.given(
						{ refreshVersion: 0, isReloading: false, olderFrom: null },
						{
							window: { window: WINDOW, nowMs: USERS_NOW },
							overview: { profile, activity, issues },
						},
					)
					s.keepPending("calendar").keepPending("groupStats")
					s.expect(HtmlLocator.role("button", { name: "Load more" })).toExist()
				}),
			),
		),
	).resolves.toBeUndefined()
})
