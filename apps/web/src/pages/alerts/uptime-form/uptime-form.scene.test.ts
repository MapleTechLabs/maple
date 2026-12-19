import { Select, SelectEvents } from "@maple/views/kit/Select"

import { Effect } from "effect"
import { describe, expect, it } from "vitest"

import { httpMonitor } from "../../../kit/uptime/test-monitors"

import { button, editing, given, run, text, textbox, withUrl } from "./scene"

describe("uptime monitor form", () => {
	it("TCP and DNS checks are named after their target, and a port out of range says which values work", async () => {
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
	})

	it("refuses private hosts and invalid cron schedules before saving, in the server's words", async () => {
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
	})

	it("an edited monitor's destinations are not called unavailable before they sync, and can be removed", async () => {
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
})
