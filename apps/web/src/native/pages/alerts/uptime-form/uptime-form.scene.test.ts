// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Select, SelectEvents } from "@maple/views/kit/Select"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../model/kit/alert-test-rows"
import { httpMonitor } from "../../../model/kit/uptime/test-monitors"
import { ENTRY_MODEL } from "./def"
import { uptimeFormFixtureProps } from "./fixtures"
import { button, editing, given, run, text, textbox, URL_BOX, withUrl } from "./scene"
import { ZONES } from "./states"
import { UptimeFormPageNoDeps } from "./UptimeFormPage"

describe("uptime monitor form", () => {
	it("a new HTTP check without a URL lists what is missing and cannot be created", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("Add the URL to check.")).toExist()
					s.expect(button("Create monitor")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Create stays disabled until the session confirms a manager", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						UptimeFormPageNoDeps,
						uptimeFormFixtureProps(ORG, {}, { isSessionPending: true }),
					)
					s.given(ENTRY_MODEL, {
						services: [],
						timeZones: ZONES,
						destinations: [],
						allowance: null,
					})
					s.keepPending("grants")
					s.type(URL_BOX, "https://api.acme.dev/health")
					s.expect(button("Create monitor")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl("https://api.acme.dev/health")
					s.expect(button("Create monitor")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the name follows the URL until it is typed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* withUrl("https://api.acme.dev/checkout/health")
					s.expect(textbox("Name")).toHaveValue("api.acme.dev/checkout/health")
					s.expect(text("Ready to save")).toExist()
					s.type(textbox("Name"), "Checkout")
					s.type(URL_BOX, "https://api.acme.dev/other")
					s.expect(textbox("Name")).toHaveValue("Checkout")
				}),
			),
		).resolves.toBeUndefined()
	})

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

	it("switching to Heartbeat swaps the request for a schedule, its header and the ping URL note", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(
						text("Maple checks it from Ashburn, US and records every check as a trace."),
					).toExist()
					s.click(button(/Heartbeat/u))
					s.expect(text("The ping URL appears after you create the monitor.")).toExist()
					s.expect(textbox("Grace period")).toExist()
					s.expect(URL_BOX).toBeAbsent()
					s.expect(
						text("Maple records every ping and alerts when one is late or reports a failure."),
					).toExist()
					s.expect(
						text("Maple checks it from Ashburn, US and records every check as a trace."),
					).toBeAbsent()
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

	it("the service from the URL is preselected", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { serviceName: "checkout-api" } })
					s.expect(HtmlLocator.role("combobox", { name: "Service" })).toHaveText("checkout-api")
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
