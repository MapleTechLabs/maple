// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Locator } from "@effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { LIMIT_REACHED_CODE, monitorHref } from "../../../../page/kit/uptime/commands"
import { formFromMonitor, wirePayload } from "../../../../page/kit/uptime/form-derive"
import { heartbeatMonitor, httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { Navigate } from "../../../app-requests"
import { changedText } from "./edit"
import { SaveUptimeDraft, TestUptimeDraft, TrackMonitorCreated, UptimeFormMessage as Msg } from "./messages"
import { allowance, button, editing, given, MEMBER, run, text, textbox, URL_BOX, withUrl } from "./scene"
import { FAILED_TEST, PASSED_TEST, POST_MONITOR } from "./states"

const HEALTH = "https://api.acme.dev/health"
const OPEN_DETAILS = Locator.and(Locator.tag("details"), Locator.attr("open", ""))

describe("uptime monitor form: test runs and saves", () => {
	it("Run test sends the draft and shows the status, each passing check and the body", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH)
					s.click(button("Run test")).expectExact(TestUptimeDraft)
					expect(s.pending[0]?.command.args).toMatchObject({
						config: { type: "http", url: HEALTH },
					})
					s.resolve(
						TestUptimeDraft,
						Msg.SucceededTest({ result: { ...PASSED_TEST, body_truncated: false } }),
					)
					s.expect(text("200")).toExist()
					s.expect(text("Status code is 2xx")).toExist()
					s.expect(text("Response time under 2000 ms")).toExist()
					s.expect(text('{"status":"ok"}')).toExist()
					s.expect(button("Run again")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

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

	it("a failed test names the first failing check", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH)
					s.click(button("Run test")).expectExact(TestUptimeDraft)
					s.resolve(TestUptimeDraft, Msg.SucceededTest({ result: FAILED_TEST }))
					s.expect(text("Status code 503 is not 2xx")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a create past the plan's allowance shows the server's limit beside the buttons", async () => {
		const message =
			"This organization already has 25 uptime monitors, the most its plan allows. Delete one or upgrade to add more."
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH)
					s.click(button("Create monitor")).expectExact(SaveUptimeDraft)
					s.resolve(
						SaveUptimeDraft,
						Msg.FailedSave({
							failure: {
								...toLoadFailure(new Error(message)),
								message,
								code: LIMIT_REACHED_CODE,
							},
						}),
					)
					expect(s.pending).toHaveLength(0)
					s.expect(text("Uptime monitor limit reached")).toExist()
					s.expect(text(message)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("past the included monitors on a paid plan, the form says what one more costs", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH, { allowance: allowance(12, true) })
					s.expect(text("This monitor adds $0.50 a month to your bill")).toExist()
					s.expect(button("Create monitor")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the tenth monitor is announced as the last free one, and the first few say nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ allowance: allowance(9, true) })
					s.expect(text("This is your last included monitor")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ allowance: allowance(3, true) })
					s.expect(text("This is your last included monitor")).toBeAbsent()
					s.expect(text("This monitor adds $0.50 a month to your bill")).toBeAbsent()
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

	it("editing reads no balance, so a capped trial can still save its changes", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* editing(httpMonitor())
					s.expect(text("You've used all 10 included monitors")).toBeAbsent()
					s.expect(button("Save changes")).toBeDisabled(false)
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

	it("a saved monitor is tracked and opens its page with a toast", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl(HEALTH)
					s.click(button("Create monitor")).expectExact(SaveUptimeDraft)
					expect(s.pending[0]?.command.args).toMatchObject({
						editingId: null,
						payload: { name: "api.acme.dev/health", config: { type: "http", url: HEALTH } },
					})
					const monitor = httpMonitor()
					s.resolve(SaveUptimeDraft, Msg.SucceededSave({ monitor }))
					s.expectExact(TrackMonitorCreated, Navigate)
					expect(s.pending[0]?.command.args).toEqual({ kind: monitor.kind })
					expect(s.pending[1]?.command.args).toEqual({
						url: monitorHref(monitor.id),
						isReplace: true,
						toast: { type: "success", title: "Monitor created", description: "" },
					})
					s.resolve(TrackMonitorCreated, Component.noop).resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("editing fills the form from the monitor and saves without a product event", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const monitor = httpMonitor()
					const s = yield* editing(monitor)
					s.expect(textbox("Name")).toHaveValue("checkout-api")
					s.expect(button(/TCP port/u)).toBeDisabled()
					s.click(button("Save changes")).expectExact(SaveUptimeDraft)
					expect(s.pending[0]?.command.args).toMatchObject({ editingId: monitor.id })
					s.resolve(SaveUptimeDraft, Msg.SucceededSave({ monitor }))
					s.expectExact(Navigate).resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("editing a monitor does not announce what happens after creating one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* editing(heartbeatMonitor())
					s.expect(text("The ping URL appears after you create the monitor.")).toBeAbsent()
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
