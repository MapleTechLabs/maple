import { describe, expect, it } from "@effect/vitest"
import { describeMalformedBearer } from "./resolve-tenant"

describe("describeMalformedBearer", () => {
	it("lets Maple keys, JWTs and absent tokens through to the lookup", () => {
		expect(describeMalformedBearer("maple_ak_abc123")).toBeUndefined()
		expect(describeMalformedBearer("aaa.bbb.ccc")).toBeUndefined()
		expect(describeMalformedBearer(undefined)).toBeUndefined()
	})
})
