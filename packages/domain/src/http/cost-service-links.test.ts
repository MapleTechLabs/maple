import { Result, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { CostServiceLinkPutRequest } from "./cost-service-links"

const decode = Schema.decodeUnknownResult(CostServiceLinkPutRequest)
const link = (value: string, serviceName: string) => decode({ match: "resource", value, serviceName })

describe("CostServiceLinkPutRequest", () => {
	it("refuses a NUL, which Postgres text cannot store", () => {
		expect(Result.isSuccess(link("we\u0000b", "api"))).toBe(false)
		expect(Result.isSuccess(link("web", "a\u0000pi"))).toBe(false)
	})
	it("counts a value as the SQL writes it: an escaped character takes the bytes of its escape", () => {
		// `;` is written as four bytes: 75 of them are 300, the most a value takes.
		expect(Result.isSuccess(link(Str.repeat(75)(";"), "api"))).toBe(true)
		expect(Result.isSuccess(link(Str.repeat(76)(";"), "api"))).toBe(false)
		// A quote or a backslash takes two.
		expect(Result.isSuccess(link("web", Str.repeat(60)("'")))).toBe(true)
		expect(Result.isSuccess(link("web", Str.repeat(61)("\\")))).toBe(false)
	})
})
