import { describe, expect, it } from "@effect/vitest"
import { objectStoreError } from "./cloudflare-adapters"

describe("objectStoreError", () => {
	it.each([
		{ r2: { code: 10001 }, transient: true },
		{ r2: { code: 10043 }, transient: true },
		{ r2: { code: 10058 }, transient: true },
		{ r2: { code: 10012 }, transient: false },
		{ r2: {}, transient: false },
	])("marks the R2 error $r2 as transient: $transient", ({ r2, transient }) => {
		const cause = new Error("put: refused")
		const error = objectStoreError({ message: cause.message, cause, ...r2 })
		expect(error.transient).toBe(transient)
		expect(error.message).toBe("put: refused")
	})
})
