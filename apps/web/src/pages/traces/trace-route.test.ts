import { describe, expect, it } from "vitest"
import { attributeFilterUrl } from "./trace-route"

const decoded = (url: string): string => decodeURIComponent(url)

describe("attributeFilterUrl", () => {
	it("keeps a span attribute named like a span field apart from the field", () => {
		const url = decoded(attributeFilterUrl("span", "span.kind", "Client", false))
		expect(url).toContain('"key":"attr.span.kind"')
		expect(decoded(attributeFilterUrl("span", "attr.status.code", "x", true))).toContain(
			'"key":"attr.attr.status.code"',
		)
	})

	it("leaves ordinary span keys and every resource key as they are", () => {
		expect(decoded(attributeFilterUrl("span", "http.route", "/a", false))).toContain('"key":"http.route"')
		expect(decoded(attributeFilterUrl("resource", "span.kind", "Client", false))).toContain(
			'"key":"span.kind"',
		)
	})
})
