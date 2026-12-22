import { expect, test } from "vitest"
import { typedTags, withTags } from "./TagEditor"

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
