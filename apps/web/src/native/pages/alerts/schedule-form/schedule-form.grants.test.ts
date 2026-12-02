// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutSchedule, ONCALL_NOW } from "../../../../page/alerts/shared/oncall-test-fixtures"
import { button, given, run, text } from "./scene"

// Saving a schedule needs `oncall:manage`; the form follows the session's grants.
const DENIAL = Policy.denialFor("oncall:manage").message

describe("schedule form grants", () => {
	it.each([
		["an analyst", Policy.grantsOf(["org:analyst"])],
		["a member", Policy.grantsOf(["org:member"])],
	])("%s creating sees the denial and a way back to on-call, not the form", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants })
					s.expect(text(DENIAL)).toExist()
					s.expect(HtmlLocator.role("link", { name: "Back to on-call" })).toExist()
					s.expect(button("Create schedule")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member editing is sent back to the schedule", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						grants: Policy.grantsOf(["org:member"]),
						existing: checkoutSchedule(ONCALL_NOW),
						overrides: [],
					})
					s.expect(text(DENIAL)).toExist()
					s.expect(HtmlLocator.role("link", { name: "Back to the schedule" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an engineer may create", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text(DENIAL)).toBeAbsent()
					s.expect(button("Create schedule")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
