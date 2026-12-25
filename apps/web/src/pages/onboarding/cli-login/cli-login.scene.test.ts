import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { expect, it } from "vitest"
import { nativeWorkspace } from "../test-workspace"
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

const entered = (props: Omit<CliLoginProps, "workspace">) =>
	HtmlScene.make(CliLoginPageNoDeps, { workspace, here: "us", ...props })

it("CLI login", async () => {
	// typing the eight characters inspects the code, then approving reports success
	await expect(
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
					.resolve(DecideCliDevice, CliLoginMessage.SucceededDecideCliDevice({ action: "approve" }))
					.expect(Locator.text("CLI access approved"))
					.toExist()
			}),
		),
	).resolves.toBeUndefined()

	// an unknown code shows the API's message and marks the field invalid
	await expect(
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
				// Another full code pasted over the refused one, dash and all, is checked too.
				s.type(codeField, "WDJB-MJHT")
					.expectHas(InspectCliDevice.make({ userCode: "WDJB-MJHT" }))
					.resolve(HtmlCommand.Focus, { found: true })
				s.resolve(
					InspectCliDevice,
					CliLoginMessage.SucceededInspectCliDevice({
						userCode: "WDJB-MJHT",
						info,
						status: "complete",
					}),
				)
			}),
		),
	).resolves.toBeUndefined()

	// a decision that failed can be tried again without retyping the code
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* entered({ userCode: "WDJB-MJHT" })
				const inspected = () =>
					s.resolve(
						InspectCliDevice,
						CliLoginMessage.SucceededInspectCliDevice({
							userCode: "WDJB-MJHT",
							info,
							status: "pending",
						}),
					)
				inspected()
				s.click(HtmlLocator.role("button", { name: "Approve" }))
					.resolve(DecideCliDevice, CliLoginMessage.FailedDecideCliDevice({ message: "Offline." }))
					.expect(Locator.text("Offline."))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Try again" }))
					.expectHas(InspectCliDevice.make({ userCode: "WDJB-MJHT" }))
				inspected()
				s.expect(HtmlLocator.role("button", { name: "Approve" })).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// typing over a refused code keeps the field, and only the code it ends on counts
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* entered({ userCode: "ZZZZ-ZZZZ" })
				const refused = (userCode: string) =>
					s.resolve(
						InspectCliDevice,
						CliLoginMessage.FailedInspectCliDevice({ userCode, message: "Expired." }),
					)
				refused("ZZZZ-ZZZZ")
				s.type(codeField, "W")
					.expectHas(InspectCliDevice.make({ userCode: "WZZZ-ZZZZ" }))
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(codeField)
					.toExist()
					.keepPending(InspectCliDevice)
					.type(Locator.attr("id", "cli-login-code-2"), "D")
					.resolve(HtmlCommand.Focus, { found: true })
				refused("WZZZ-ZZZZ")
				s.expect(Locator.text("Expired.")).toBeAbsent()
				refused("WDZZ-ZZZZ")
				s.expect(Locator.text("Expired.")).toExist().expect(codeField).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a code from the URL is inspected on entry, normalised
	await expect(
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
	).resolves.toBeUndefined()

	// an answer for another code is dropped
	await expect(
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
	).resolves.toBeUndefined()

	// a code another region issued is not looked up here, and the page names that region
	await expect(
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
	).resolves.toBeUndefined()
})
