// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ORGS } from "../../../kit/org-switcher-fixtures"
import { LeaveForUrl } from "../workspace"
import { WrongRegionPageNoDeps, type WrongRegionProps } from "./WrongRegionPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS: WrongRegionProps = {
	region: "eu",
	href: "/traces",
	leaveTarget: null,
	orgName: "Acme EU",
	memberships: ORGS,
	activeOrgId: ORGS[0].id,
	regionUrl: "https://app.eu.maple.dev",
}

describe("wrong-region screen", () => {
	// The "Open in" link and "Switch organization" are the switcher's (`OrgSwitcherLayout.RegionActions`,
	// tested with the switcher); the parity test holds the composed notice.
	it("an org another region serves names its region and stays put", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(WrongRegionPageNoDeps, PROPS)
					s.expectExact()
						.expect(HtmlLocator.role("heading", { name: "Acme EU is in the EU region" }))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a user with no org in this region goes to the org's region on the same page", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(WrongRegionPageNoDeps, {
						...PROPS,
						leaveTarget: "https://app.eu.maple.dev/traces",
					})
					s.expectExact(LeaveForUrl.make({ url: "https://app.eu.maple.dev/traces" }))
						.expect(HtmlLocator.role("status", { name: "Loading Maple" }))
						.toExist()
						.resolve(LeaveForUrl, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
