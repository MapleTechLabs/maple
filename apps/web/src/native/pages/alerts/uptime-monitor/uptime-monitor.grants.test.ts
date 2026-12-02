// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { pausedMonitor } from "../../../../page/kit/uptime/test-monitors"
import { ShowToast } from "../../../app-requests"
import { ToggleMonitorEnabled, UptimeMonitorMessage as Msg } from "./messages"
import { button, given, link, run } from "./scene"
import { failure, MEMBER } from "./states"

const DENIAL = Policy.denialFor("uptime_monitors:manage").message

describe("uptime monitor page grants", () => {
	it("a member reads the monitor and sees pause, edit and Check now locked, with who can use them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: MEMBER })
					s.expect(button("Pause")).toBeDisabled()
					s.expect(button("Edit")).toBeDisabled()
					s.expect(link("Edit")).toBeAbsent()
					s.expect(button("Check now")).toBeDisabled()
					s.expect(HtmlLocator.role("group", { name: DENIAL })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a role holding only Manage uptime monitors can resume, edit and check, and hears a failed resume", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						monitor: pausedMonitor(),
						grants: Policy.grantsOf(["org:custom"], ["uptime_monitors:manage"]),
					})
					s.expect(link("Edit")).toExist()
					s.expect(button("Check now")).toBeDisabled(false)
					s.expect(HtmlLocator.role("group", { name: DENIAL })).toBeAbsent()
					s.click(button("Resume")).expectExact(ToggleMonitorEnabled)
					expect(s.pending[0]?.command.args).toMatchObject({ enabled: true })
					s.resolve(ToggleMonitorEnabled, Msg.FailedToggleMonitor({ failure })).expectExact(
						ShowToast,
					)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't update the monitor",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("without a session (self-hosted) every control is open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ isSelfHosted: true })
					s.expect(button("Pause")).toBeDisabled(false)
					s.expect(link("Edit")).toExist()
					s.expect(button("Check now")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
