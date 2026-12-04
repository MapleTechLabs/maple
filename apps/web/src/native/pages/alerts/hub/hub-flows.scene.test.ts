// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { FLOWS } from "../../../model/alerts/flows/test-fixtures"
import { RefreshAlertFlows } from "../../../queries/alert-flows"
import { button, given, run, text } from "./scene"
import { LOADED } from "./states"

const RULES_TAB = { ...LOADED, at: { tab: "rules" as const } }
const UNKNOWN = /Couldn't load alert flows/u

const isReading = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }) =>
	Arr.some(s.queryInfo, (info) => info.name === "flows" && info.args !== undefined)

describe("alerts hub, alert flows", () => {
	it("flows that could not be read say so over the rules, and Try again reads them again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...RULES_TAB, hasAlertFlows: true, flows: { failed: "down" } })
					s.expect(text(UNKNOWN)).toExist()
					s.click(button("Try again")).expectExact(RefreshAlertFlows)
					s.resolve(RefreshAlertFlows, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("read flows say nothing; outside the alertFlows rollout the hub reads no flows", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const read = yield* given({ ...RULES_TAB, hasAlertFlows: true, flows: { ok: FLOWS } })
					read.expect(text(UNKNOWN)).toBeAbsent()
					expect(isReading(read)).toBe(true)
					const outside = yield* given(RULES_TAB)
					outside.expect(text(UNKNOWN)).toBeAbsent()
					expect(isReading(outside)).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
