import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { isProfileAttributeUnread } from "./profile-filters"

const unread = (profileAttr: string | undefined) => isProfileAttributeUnread({ profileAttr })

describe("the Profiles tab's attribute filter", () => {
	test("text without both sides of the = is one no read takes", () => {
		expect(Arr.every(["region", "region=", "=eu"], unread)).toBe(true)
	})

	test("a whole pair is applied, and an empty box has nothing to apply", () => {
		expect(Arr.some([undefined, "", "  ", "region=eu", "query=a=b"], unread)).toBe(false)
	})
})
