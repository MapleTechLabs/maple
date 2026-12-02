// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { ENTRY_MODEL } from "./def"
import { uptimeFormFixtureProps } from "./fixtures"
import { button, editing, given, run, text, URL_BOX } from "./scene"
import { ZONES } from "./states"
import { UptimeFormPageNoDeps } from "./UptimeFormPage"

// Saving a monitor needs `uptime_monitors:manage`; the form follows the session's grants.
const DENIAL = Policy.denialFor("uptime_monitors:manage").message
const ANALYST = Policy.grantsOf(["org:analyst"])
const MEMBER = Policy.grantsOf(["org:member"])

describe("uptime form grants", () => {
	it.each([
		["an analyst", ANALYST],
		["a member", MEMBER],
	])("%s creating sees the denial and a way back, not the form", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants })
					s.expect(text(DENIAL)).toExist()
					s.expect(HtmlLocator.role("link", { name: "Back to uptime" })).toExist()
					s.expect(URL_BOX).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member editing is sent back to the monitor", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* editing(httpMonitor(), { grants: MEMBER })
					s.expect(text(DENIAL)).toExist()
					s.expect(HtmlLocator.role("link", { name: "Back to the monitor" })).toExist()
					s.expect(button("Save changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("self-hosted mode has no session and may create", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(UptimeFormPageNoDeps, uptimeFormFixtureProps(ORG))
					s.given(ENTRY_MODEL, {
						services: [],
						timeZones: ZONES,
						destinations: [],
						allowance: null,
					})
					s.type(URL_BOX, "https://api.acme.dev/health")
					s.expect(text(DENIAL)).toBeAbsent()
					s.expect(button("Create monitor")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
