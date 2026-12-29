import { Select, SelectEvents } from "@maple/views/kit/Select"

import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"

import { ORG } from "../../../kit/alert-test-rows"
import { MONITOR_NOT_FOUND_CODE } from "../../../kit/uptime/commands"
import { httpMonitor } from "../../../kit/uptime/test-monitors"
import { RefreshUptimeMonitor } from "../../../queries/uptime"

import { ENTRY_MODEL } from "./def"
import { uptimeFormFixtureProps } from "./fixtures"
import { button, editing, ENGINEER, given, publicId, run, text, textbox, withUrl } from "./scene"
import { ZONES } from "./states"
import { UptimeFormPageNoDeps } from "./UptimeFormPage"

it("uptime monitor form", async () => {
	// TCP and DNS checks are named after their target, and a port out of range says which values work
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given()
				s.click(button(/TCP port/u))
				s.type(textbox("Host"), "db.acme.dev")
				s.type(textbox("Port"), "99999")
				s.expect(text("The port must be a whole number from 1 to 65535.")).toExist()
				s.type(textbox("Port"), "5432")
				s.expect(textbox("Name")).toHaveValue("db.acme.dev:5432")
				s.expect(text("Add a name.")).toBeAbsent()
				s.click(button(/DNS record/u))
				s.type(textbox("Hostname"), "example.com")
				s.childEmit(Select, "uptime-record-type", SelectEvents.ChangedValue({ value: "MX" }))
				s.expect(textbox("Name")).toHaveValue("MX example.com")
			}),
		),
	).resolves.toBeUndefined()

	// refuses private hosts and invalid cron schedules before saving, in the server's words
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* withUrl("http://127.0.0.1:8080/health")
				s.expect(
					text("URL host '127.0.0.1' is not allowed (loopback, private, or metadata range)"),
				).toExist()
				s.expect(text("Ready to save")).toBeAbsent()
				s.click(button(/TCP port/u))
				s.type(textbox("Host"), "10.0.0.5")
				s.type(textbox("Port"), "5432")
				s.expect(
					text("Host '10.0.0.5' is not allowed (loopback, private, or metadata range)"),
				).toExist()
				s.expect(button("Create monitor")).toBeDisabled()
				s.click(button(/Heartbeat/u))
				s.type(textbox("Name"), "nightly")
				s.click(button("Cron expression"))
				s.type(textbox("Cron expression"), "every night")
				s.expect(text("'every night' in UTC is not a valid cron schedule")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// an edited monitor's destinations are not called unavailable before they sync, and can be removed
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* editing(httpMonitor(), { destinations: false })
				s.expect(text("Unavailable destination")).toBeAbsent()
				s.expect(button("Stop notifying Destination")).toExist()
				s.click(button("Stop notifying Destination"))
				s.expect(text("Nobody yet. The incident still opens in the inbox.")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("a monitor that failed to load can be read again, and a deleted one says so", () =>
	expect(
		run(
			Effect.gen(function* () {
				const failing = (failure: LoadFailure) =>
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(
							UptimeFormPageNoDeps,
							uptimeFormFixtureProps(
								ORG,
								{ monitorId: publicId(httpMonitor().id) },
								{ grants: ENGINEER },
							),
						)
						const loaded = { services: [], timeZones: ZONES, destinations: [], grants: ENGINEER }
						s.given(ENTRY_MODEL, loaded)
						return s.loadFailed("existing", failure)
					})
				const down = toLoadFailure(new Error("upstream timed out"))
				const failed = yield* failing(down)
				failed.click(button("Try again")).expectExact(RefreshUptimeMonitor)
				failed.resolve(RefreshUptimeMonitor, Component.noop)
				const gone = yield* failing({ ...down, code: MONITOR_NOT_FOUND_CODE })
				gone.expect(text("Monitor not found")).toExist()
				gone.expect(button("Try again")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined())

it("leaving asks once something is typed, not for a kind picked", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* given()
				s.click(button(/TCP port/u))
				expect(s.subscriptions).toContain("blocking:false")
				s.type(textbox("Host"), "db.acme.dev")
				expect(s.subscriptions).toContain("blocking:true")
				s.type(textbox("Host"), "")
				expect(s.subscriptions).toContain("blocking:false")
			}),
		),
	).resolves.toBeUndefined())
