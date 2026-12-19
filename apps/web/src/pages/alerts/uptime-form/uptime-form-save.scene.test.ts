import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"

import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"

import { formFromMonitor, wirePayload } from "../../../kit/uptime/form-derive"
import { heartbeatMonitor } from "../../../kit/uptime/test-monitors"

import { changedText } from "./edit"
import { SaveUptimeDraft, TestUptimeDraft, UptimeFormMessage as Msg } from "./messages"
import { allowance, button, editing, given, MEMBER, run, text, textbox, URL_BOX, withUrl } from "./scene"
import { PASSED_TEST, POST_MONITOR } from "./states"

const HEALTH = "https://api.acme.dev/health"
const OPEN_DETAILS = Locator.and(Locator.tag("details"), Locator.attr("open", ""))

describe("uptime monitor form: test runs and saves", () => {
	it("a test result is dropped once the URL changes, even one still in flight", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH)
					s.click(button("Run test")).expectExact(TestUptimeDraft)
					s.resolve(TestUptimeDraft, Msg.SucceededTest({ result: PASSED_TEST }))
					s.expect(text("200")).toExist()
					s.type(URL_BOX, "https://api.acme.dev/other")
					s.expect(text("200")).toBeAbsent()
					s.click(button("Run test")).expectExact(TestUptimeDraft)
					s.keepPending(TestUptimeDraft).type(URL_BOX, "https://api.acme.dev/third")
					s.resolve(TestUptimeDraft, Msg.SucceededTest({ result: PASSED_TEST }))
					s.expect(text("200")).toBeAbsent()
					s.expect(button("Run test")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a trial at its included monitors is sent to Billing to add a card instead of creating", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH, { allowance: allowance(10, false) })
					s.expect(text("You've used all 10 included monitors")).toExist()
					s.expect(button("Create monitor")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save says why inline, with no toast over the action bar", async () => {
		const message = "URL host 'internal.acme.dev' resolves to a loopback, private, or metadata address"
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH)
					s.click(button("Create monitor")).expectExact(SaveUptimeDraft)
					s.keepPending(SaveUptimeDraft).expect(button("Create monitor")).toBeDisabled()
					s.resolve(
						SaveUptimeDraft,
						Msg.FailedSave({ failure: { ...toLoadFailure(new Error(message)), message } }),
					)
					expect(s.pending).toHaveLength(0)
					s.expect(text("Couldn't save the monitor")).toExist()
					s.expect(text(message)).toExist()
					s.expect(button("Create monitor")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member sees that the form is managers-only, and cannot save", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: MEMBER })
					s.expect(text(Policy.denialFor("uptime_monitors:manage").message)).toExist()
					s.expect(button("Create monitor")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an edited POST check with a saved body opens on its headers and body, and a fresh one starts closed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* editing(POST_MONITOR)
					s.expect(OPEN_DETAILS).toExist()
					s.expect(textbox("Body")).toHaveValue('{"ping":true}')
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(OPEN_DETAILS).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a heartbeat grace that is not whole minutes survives an unrelated edit", () => {
		const monitor = heartbeatMonitor()
		const form = formFromMonitor({
			...monitor,
			config: { type: "heartbeat", schedule: { type: "interval", seconds: 3600 }, grace_seconds: 90 },
		})
		expect(wirePayload(changedText(form, "name", "Renamed"), true)).toMatchObject({
			name: "Renamed",
			config: { grace_seconds: 90 },
		})
	})
})
