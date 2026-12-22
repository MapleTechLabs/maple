import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { ADA, ADA_SECURED, NOW } from "./fixture-account"
import { PasskeysTab } from "./PasskeysTab"
import { ProfileTab } from "./ProfileTab"
import { run, text } from "../../../testing/scene-helpers"

const passkeys = Effect.gen(function* () {
	const s = yield* HtmlScene.make(PasskeysTab, { nowMs: NOW, timeZone: "UTC" })
	s.loaded("user", ADA_SECURED)
	return s
})

it("a browser without passkeys still lists the ones made elsewhere", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* passkeys
				s.loaded("isSupported", false)
				s.expect(text("MacBook Touch ID")).toExist()
				s.expect(text("This browser does not support passkeys")).toExist()
			}),
		),
	).resolves.toBeUndefined())

it("the profile shows the uploaded picture", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ProfileTab, {})
				const imageUrl = "https://img.example.test/ada.png"
				s.loaded("user", { ...ADA, hasImage: true, imageUrl })
				s.expect(Locator.tag("img")).toHaveAttribute("src", imageUrl)
			}),
		),
	).resolves.toBeUndefined())
