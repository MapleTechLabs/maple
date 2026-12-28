import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { cappedInput, TagEditor, typedTags, withTags } from "./TagEditor"

test("a dashboard's tags keep their spelling when one is added", () => {
	const imported = ["Production", "a-tag-longer-than-the-32-characters-typing-allows"]
	expect(withTags(imported, typedTags("SLO, production"))).toEqual([
		"Production",
		"a-tag-longer-than-the-32-characters-typing-allows",
		"slo",
	])
})

test("a pasted list is capped per tag, not as a whole", () => {
	expect(typedTags("payments, checkout, team-platform, europe")).toEqual([
		"payments",
		"checkout",
		"team-platform",
		"europe",
	])
})

test("the box stops each tag at 32 characters, so none is cut only once it is added", () => {
	expect(cappedInput("team-platform-observability-eu-west")).toBe("team-platform-observability-eu-w")
	const typed = cappedInput("slo, team-platform-observability-eu-west, api")
	expect(typed).toBe("slo, team-platform-observability-eu-w, api")
	expect(typedTags(typed)).toEqual(["slo", "team-platform-observability-eu-w", "api"])
})

test("the Enter that confirms an input method's text does not add half a tag", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(TagEditor, {
						id: "tags",
						open: true,
						name: "Payments",
						tags: [],
						allTags: [],
					})
					const input = Locator.attr("id", "tag-editor-input")
					s.type(input, "支払")
					s.keydown(input, "Enter", { composing: true }).expectIgnored()
					s.keydown(input, "Enter")
					s.expect(HtmlLocator.role("button", { name: "Remove tag 支払" })).toExist()
				}),
			),
		),
	).resolves.toBeUndefined())
