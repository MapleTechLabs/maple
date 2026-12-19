import { describe, expect, it } from "vitest"
import { exceptionOf } from "./error-causes"

describe("exceptionOf", () => {
	it("keeps a DOMException-style code, which OTel uses as exception.type", () => {
		const error = Object.assign(new Error("gone", { cause: new Error("why") }), { code: 20 })
		expect(exceptionOf(error)).toMatchObject({ code: 20, name: "Error", message: "gone" })
	})
})
