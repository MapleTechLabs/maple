// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's iPhone app card, ported from `shell/ios-app-prompt.scene.test.ts`: who sees it, where
// it sends them, and that closing it asks the parent to save it for that user.
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { IOS_APP_STORE_URL } from "@maple/domain/mobile-app"
import { Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { IosAppPrompt } from "./IosAppPrompt"

const Host = Html.component({
	name: "IosAppPromptHost",
	props: Schema.Struct({ userId: Schema.NullOr(Schema.String), isMobile: Schema.Boolean }),
	model: Schema.Struct({ dismissed: Schema.Array(Schema.String) }),
	message: Schema.String,
}).make({
	init: () => ({ dismissed: [] }),
	update: ($, userId) => $.evolve({ dismissed: (dismissed) => [...dismissed, userId] }),
	view: (h, model) =>
		h.main.children(
			// The parent stops passing the user once it saved the dismissal.
			...IosAppPrompt(h, {
				userId: Arr.contains(model.dismissed, h.props.userId ?? "") ? null : h.props.userId,
				isMobile: h.props.isMobile,
				onDismiss: (userId) => userId,
			}),
			h.output.children(Arr.join(model.dismissed, ",")),
		),
})

type Props = typeof Host.props.Type

const run = (props: Props, steps: (s: HtmlScene.Steps<typeof Host>) => void): Promise<void> =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				steps(yield* HtmlScene.make(Host, props))
			}),
		),
	)

/** A resolved run is a passed one: each `expect` step throws on a failed check. */
const expectScene = (props: Props, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	expect(run(props, steps)).resolves.toBeUndefined()

const card = HtmlLocator.role("region", { name: "Maple Companion" })
const store = HtmlLocator.role("link", { name: "Download on the App Store" })
const code = HtmlLocator.role("img", { name: "QR code to Maple Companion on the App Store" })
const dismiss = HtmlLocator.role("button", { name: "Dismiss" })

describe("iPhone app prompt", () => {
	it("a signed-in user gets the store link and a code to scan, and closing it asks to save under their id", async () => {
		await expectScene({ userId: "user_a", isMobile: false }, (s) =>
			s
				.expect(card)
				.toExist()
				.expect(store)
				.toHaveAttribute("href", IOS_APP_STORE_URL)
				.expect(code)
				.toExist()
				.click(dismiss)
				.expect(Locator.tag("output"))
				.toHaveText("user_a")
				.expect(card)
				.toBeAbsent(),
		)
	})

	it("a phone gets the badge without a code, and no user gets no card", async () => {
		await expectScene({ userId: "user_a", isMobile: true }, (s) =>
			s.expect(store).toHaveAttribute("href", IOS_APP_STORE_URL).expect(code).toBeAbsent(),
		)
		await expectScene({ userId: null, isMobile: false }, (s) => s.expect(card).toBeAbsent())
	})
})
