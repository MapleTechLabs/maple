// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { nativeWorkspace } from "../parity-workspace"
import { CliLoginPageNoDeps, type CliLoginProps } from "./CliLoginPage"
import { CliLoginMessage, DecideCliDevice, InspectCliDevice } from "./messages"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const info = {
	userCode: "WDJB-MJHT",
	deviceName: "Maple CLI on ada-macbook-pro",
	expiresAtLabel: "12:10:00 PM",
}

const workspace = nativeWorkspace("self-hosted")
// The first slot: the label names it through `for`, and the slot group through `aria-labelledby`.
const codeField = Locator.attr("id", "cli-login-code")
const status = HtmlLocator.role("status")
const ENTER_CODE = "Enter the eight-character code shown in your terminal."

const entered = (props: Omit<CliLoginProps, "workspace">) =>
	HtmlScene.make(CliLoginPageNoDeps, { workspace, here: "us", ...props })

describe("CLI login", () => {
	it("typing the eight characters inspects the code, then approving reports success", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.expectExact()
						.type(codeField, "wdjbmjht")
						.expectHas(InspectCliDevice.make({ userCode: "WDJB-MJHT" }))
						// The paste fills every slot and moves focus to the last one.
						.resolve(HtmlCommand.Focus, { found: true })
						.expect(status)
						.toHaveText("Checking authorization…")
						.resolve(
							InspectCliDevice,
							CliLoginMessage.SucceededInspectCliDevice({
								userCode: "WDJB-MJHT",
								info,
								status: "pending",
							}),
						)
						.expect(Locator.text("Maple CLI on ada-macbook-pro"))
						.toExist()
						.click(HtmlLocator.role("button", { name: "Approve" }))
						.expectExact(DecideCliDevice.make({ userCode: "WDJB-MJHT", action: "approve" }))
						.resolve(
							DecideCliDevice,
							CliLoginMessage.SucceededDecideCliDevice({ action: "approve" }),
						)
						.expect(Locator.text("CLI access approved"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an unknown code shows the API's message and marks the field invalid", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered({ userCode: "ZZZZ-ZZZZ" })
					s.resolve(
						InspectCliDevice,
						CliLoginMessage.FailedInspectCliDevice({
							userCode: "ZZZZ-ZZZZ",
							message: "This CLI login code is invalid or expired.",
						}),
					)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("This CLI login code is invalid or expired.")
						.expect(HtmlLocator.role("group"))
						.toHaveAttribute("aria-invalid", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("a code from the URL is inspected on entry, normalised", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered({ userCode: "wdjb-mjht" })
					s.expectExact(InspectCliDevice.make({ userCode: "WDJB-MJHT" }))
						.expect(status)
						.toHaveText("Checking authorization…")
					s.resolve(
						InspectCliDevice,
						CliLoginMessage.SucceededInspectCliDevice({
							userCode: "WDJB-MJHT",
							info,
							status: "complete",
						}),
					)
						// A code that was already approved shows the approved outcome.
						.expect(Locator.text("CLI access approved"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a short code from the URL fails without a request", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered({ userCode: "WDJB" })
					s.expectExact().expect(HtmlLocator.role("alert")).toHaveText(ENTER_CODE)
				}),
			),
		).resolves.toBeUndefined())

	it("an answer for another code is dropped", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered({ userCode: "WDJB-MJHT" })
					s.resolve(
						InspectCliDevice,
						CliLoginMessage.SucceededInspectCliDevice({
							userCode: "AAAA-BBBB",
							info,
							status: "pending",
						}),
					)
						.expect(status)
						.toHaveText("Checking authorization…")
				}),
			),
		).resolves.toBeUndefined())

	it("a denial from the ready card reports it, and no decision is taken while loading", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered({ userCode: "WDJB-MJHT" })
					s.expect(HtmlLocator.role("button", { name: "Deny" }))
						.toBeAbsent()
						.resolve(
							InspectCliDevice,
							CliLoginMessage.SucceededInspectCliDevice({
								userCode: "WDJB-MJHT",
								info,
								status: "pending",
							}),
						)
						.click(HtmlLocator.role("button", { name: "Deny" }))
						.expectExact(DecideCliDevice.make({ userCode: "WDJB-MJHT", action: "deny" }))
						.resolve(
							DecideCliDevice,
							CliLoginMessage.SucceededDecideCliDevice({ action: "deny" }),
						)
						.expect(Locator.text("CLI access denied"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a code another region issued is not looked up here, and the page names that region", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered({ userCode: "WDJB-MJHT", region: "eu" })
					s.expectExact()
						.expect(Locator.text("This code is from the EU region"))
						.toExist()
						.expect(Locator.text("maple auth login --api-url "))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a code this region issued, or a link naming an unknown region, is inspected as usual", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const here = yield* entered({ userCode: "WDJB-MJHT", region: "us" })
					here.expectExact(InspectCliDevice.make({ userCode: "WDJB-MJHT" })).resolve(
						InspectCliDevice,
						CliLoginMessage.FailedInspectCliDevice({ userCode: "WDJB-MJHT", message: "Gone" }),
					)
					const unknown = yield* entered({ userCode: "WDJB-MJHT", region: "mars" })
					unknown
						.expectExact(InspectCliDevice.make({ userCode: "WDJB-MJHT" }))
						.resolve(
							InspectCliDevice,
							CliLoginMessage.FailedInspectCliDevice({
								userCode: "WDJB-MJHT",
								message: "Gone",
							}),
						)
				}),
			),
		).resolves.toBeUndefined())
})
