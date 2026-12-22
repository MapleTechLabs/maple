import { expect, test } from "vitest"
import { cappedInput, typedTags, withTags } from "./TagEditor"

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
