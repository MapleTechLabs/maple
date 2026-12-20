import { Result, Schema, String as Str } from "effect"
import { expect, it } from "vitest"
import { CostServiceLinkPutRequest } from "./cost-service-links"

const decode = Schema.decodeUnknownResult(CostServiceLinkPutRequest)
const link = (value: string, serviceName: string) => decode({ match: "resource", value, serviceName })

it("CostServiceLinkPutRequest", () => {
	// refuses a NUL, which Postgres text cannot store
	expect.soft(Result.isSuccess(link("we\u0000b", "api"))).toBe(false)
	expect.soft(Result.isSuccess(link("web", "a\u0000pi"))).toBe(false)

	// counts a value as the SQL writes it: an escaped character takes the bytes of its escape
	// `;` is written as four bytes: 75 of them are 300, the most a value takes.
	expect.soft(Result.isSuccess(link(Str.repeat(75)(";"), "api"))).toBe(true)
	expect.soft(Result.isSuccess(link(Str.repeat(76)(";"), "api"))).toBe(false)
	// A quote or a backslash takes two.
	expect.soft(Result.isSuccess(link("web", Str.repeat(60)("'")))).toBe(true)
	expect.soft(Result.isSuccess(link("web", Str.repeat(61)("\\")))).toBe(false)
})
