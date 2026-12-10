import { UserId } from "@maple/domain/http"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { otherAdminName } from "./members"

const userId = Schema.decodeSync(UserId)

const admin = (id: string, name: string | null) => ({
	userId: userId(id),
	name,
	identifier: `${id}@acme.test`,
})

describe("otherAdminName", () => {
	it("names the first admin who is not the viewer, by name else identifier", () => {
		expect(otherAdminName([admin("user_me", "Me"), admin("user_ada", "Ada")], "user_me")).toBe("Ada")
		expect(otherAdminName([admin("user_ada", null)], "user_me")).toBe("user_ada@acme.test")
	})

	it("names nobody when the viewer is the only admin", () => {
		expect(otherAdminName([admin("user_me", "Me")], "user_me")).toBeNull()
	})
})
