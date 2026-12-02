// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the builder draws, as the Foldkit builder's scene tests read it.
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	downMonitor,
	heartbeatMonitor,
	httpMonitor,
	monitorId,
} from "../../../../page/kit/uptime/test-monitors"
import { MEMBER } from "../list-states"
import { monitorKey } from "../shared/picker"
import { drawn, entered, KEY, named, run, tcpMonitor } from "./builder-test-kit"
import { BuilderMessage as Msg } from "./messages"

const { role } = HtmlLocator
const text = Locator.text

describe("status page builder view", () => {
	it("a small org's rows start closed, each with what drives it; heartbeats stay off", () =>
		expect(
			run(
				Effect.gen(function* () {
					const monitors = [httpMonitor(), downMonitor(), tcpMonitor(), heartbeatMonitor()]
					const s = yield* drawn(entered(monitors).model, monitors)
					s.expect(role("button", { name: /^checkout-api/u })).toHaveAttribute(
						"aria-expanded",
						"false",
					)
					s.expect(text("Monitor: postgres")).toExist()
					s.expect(text("nightly-billing-export")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("past eight monitors the list says how to add them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const many = Array.from({ length: 9 }, (_, index) =>
						httpMonitor({ id: monitorId(index), name: `m${index}` }),
					)
					const s = yield* drawn(entered(many).model, many)
					s.expect(
						text(
							"Nothing yet. Add your monitors, a URL for Maple to check, or a component you update yourself.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the name and address fields show what was typed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = entered([httpMonitor()])
						.send(Msg.ChangedSlug({ value: "status" }))
						.send(Msg.ChangedName({ value: "Acme" }))
					const s = yield* drawn(story.model, [httpMonitor()])
					s.expect(role("textbox", { name: "Name" })).toHaveValue("Acme")
					s.expect(role("textbox", { name: "Address" })).toHaveValue("status")
				}),
			),
		).resolves.toBeUndefined())

	it("the address hint waits for the org key, then shows the page's own address", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = entered([httpMonitor()], { withKey: false }).send(
						Msg.ChangedSlug({ value: "acme-status" }),
					)
					const pending = yield* drawn(story.model, [httpMonitor()])
					pending.expect(role("textbox", { name: "Address" })).toHaveValue("acme-status")
					pending.expect(text("/s/")).toBeAbsent()
					const keyed = yield* drawn({ ...story.model, orgKey: { _tag: "Some", value: KEY } }, [
						httpMonitor(),
					])
					keyed.expect(text(`/s/${KEY}/acme-status`)).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an open row shows its fields and its grip", () =>
		expect(
			run(
				Effect.gen(function* () {
					const monitors = [httpMonitor(), downMonitor(), tcpMonitor()]
					const key = monitorKey(downMonitor().id)
					const story = entered(monitors)
						.send(Msg.ClickedRow({ key }))
						.send(Msg.ChangedRowField({ field: "name", value: "Payments" }))
					const s = yield* drawn(story.model, monitors)
					s.expect(role("button", { name: /^Payments/u })).toHaveAttribute("aria-expanded", "true")
					s.expect(role("textbox", { name: "Shown as" })).toHaveValue("Payments")
					s.expect(role("button", { name: "Reorder Payments" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an unnamed component says so and Publish waits", () =>
		expect(
			run(
				Effect.gen(function* () {
					const monitors = [httpMonitor(), downMonitor()]
					const story = named(entered(monitors))
						.send(Msg.ClickedRow({ key: monitorKey(downMonitor().id) }))
						.send(Msg.ChangedRowField({ field: "name", value: " " }))
					const s = yield* drawn(story.model, monitors)
					s.expect(text("Add a name.")).toExist()
					s.expect(role("button", { name: "Publish page" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("with no monitors the list says what each way of adding does, and the sheet opens on the URL field", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = entered([])
					const s = yield* drawn(story.model, [])
					s.expect(
						text(
							"Nothing yet. Add a URL for Maple to check, or a component you update yourself.",
						),
					).toExist()
					const sheet = yield* drawn(story.send(Msg.ClickedAddComponents()).model, [])
					sheet.expect(role("textbox", { name: "URL to monitor" })).toExist()
					sheet.expect(role("button", { name: "Add a component without a monitor" })).toExist()
					sheet.expect(text("For what Maple can't check")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a custom domain is optional, checked as typed, and blocks the create while it is invalid", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = named(entered([httpMonitor()]))
					const s = yield* drawn(story.model, [httpMonitor()])
					s.expect(role("textbox", { name: "Domain" })).toHaveValue("")
					s.expect(text("Pick a subdomain you own")).toExist()
					s.expect(role("button", { name: "Publish page" })).toBeDisabled(false)
					const apex = yield* drawn(
						story.send(Msg.ChangedCustomDomain({ value: "acme.com" })).model,
						[httpMonitor()],
					)
					apex.expect(
						text("Use a subdomain, like status.acme.com: an apex domain cannot point at Maple."),
					).toExist()
					apex.expect(role("button", { name: "Publish page" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("Cancel sits in the publish bar beside the two ways to save, back to the list", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(named(entered([httpMonitor()])).model, [httpMonitor()])
					s.expect(
						Locator.inside(role("region", { name: "Publish" }), role("link", { name: "Cancel" })),
					).toHaveAttribute("href", "/status-pages")
				}),
			),
		).resolves.toBeUndefined())

	it("a taken address shows next to the field until it changes", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = named(entered([httpMonitor()]))
					const taken = { ...story.model, takenSlug: story.model.slug }
					const s = yield* drawn(taken, [httpMonitor()])
					s.expect(text("That address is taken. Pick another.")).toExist()
					s.expect(role("button", { name: "Publish page" })).toBeDisabled()
					const changed = yield* drawn({ ...taken, slug: "acme-status-2" }, [httpMonitor()])
					changed.expect(text("That address is taken. Pick another.")).toBeAbsent()
					changed.expect(role("button", { name: "Publish page" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("an address the API would refuse says why and cannot be sent", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = named(entered([httpMonitor()])).send(Msg.ChangedSlug({ value: "a" }))
					const s = yield* drawn(story.model, [httpMonitor()])
					s.expect(text("Use 3 to 48 lowercase letters, digits or inner hyphens.")).toExist()
					s.expect(role("button", { name: "Publish page" })).toBeDisabled()
					s.expect(role("button", { name: "Save as draft" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("a preview on its way says Updating", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = entered([httpMonitor()])
					const s = yield* drawn({ ...story.model, isPreviewLoading: true }, [httpMonitor()])
					s.expect(text("Updating")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the preview is the public renderer in a sandboxed frame, following the draft", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = named(entered([httpMonitor()]), "Acme Cloud").send(
						Msg.PickedPreviewScheme({ scheme: "dark" }),
					)
					const s = yield* drawn(story.model, [httpMonitor()])
					const frame = Locator.tag("maple-preview-frame")
					s.expect(frame).toHaveAttribute("sandbox", "allow-scripts")
					s.expect(frame).toHaveAttribute("srcdoc", /Acme Cloud/u)
					s.expect(frame).toHaveAttribute("srcdoc", /color-scheme:dark;/u)
				}),
			),
		).resolves.toBeUndefined())

	it("members are told only admins create pages", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = entered([httpMonitor()], { grants: MEMBER })
					const s = yield* drawn(story.model, [httpMonitor()], { grants: MEMBER })
					s.expect(text("Your role can't create status pages")).toExist()
					s.expect(role("button", { name: "Publish page" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

describe("status page setup method", () => {
	it("a new page starts with the choice between an agent and the dashboard", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered([httpMonitor()], { setup: null }).model, [httpMonitor()], {
						setup: null,
					})
					s.expect(role("link", { name: "Get the prompt" })).toHaveAttribute(
						"href",
						"/status-pages/new?setup=agent",
					)
					s.expect(role("link", { name: "Open the builder" })).toHaveAttribute(
						"href",
						"/status-pages/new?setup=manual",
					)
					s.expect(role("textbox", { name: "Name" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the agent method shows the MCP setup and a prompt that creates the page through it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						entered([httpMonitor()], { setup: "agent" }).model,
						[httpMonitor()],
						{
							setup: "agent",
						},
					)
					// The copy button is its own component (`AgentPromptButton`, tested in the kit); the
					// prompt is also shown in full.
					s.expect(text("2. Give your agent this prompt")).toExist()
					s.expect(text("claude mcp add")).toExist()
					s.expect(role("link", { name: "Set it up in the dashboard instead" })).toHaveAttribute(
						"href",
						"/status-pages/new?setup=manual",
					)
					s.expect(role("textbox", { name: "Name" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("switching to the dashboard keeps what was typed in the builder", () =>
		expect(
			run(
				Effect.gen(function* () {
					const typed = named(entered([httpMonitor()], { setup: "agent" }), "Acme Status").model
					const s = yield* drawn(typed, [httpMonitor()], { setup: "manual" })
					s.expect(role("textbox", { name: "Name" })).toHaveValue("Acme Status")
				}),
			),
		).resolves.toBeUndefined())

	it("a member gets no choice of method", () =>
		expect(
			run(
				Effect.gen(function* () {
					const story = entered([httpMonitor()], { grants: MEMBER, setup: null })
					const s = yield* drawn(story.model, [httpMonitor()], { grants: MEMBER, setup: null })
					s.expect(text("Your role can't create status pages")).toExist()
					s.expect(role("link", { name: "Get the prompt" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
