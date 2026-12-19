import { expect, it } from "vitest"
import { filterHeaderAttribute, resolveHeaderCapture } from "./http-headers"
import {
	type AttributeValue,
	httpErrorType,
	inStatusRanges,
	type ReadAttribute,
	responseStatus,
} from "./http-status"

const attributes =
	(values: Record<string, AttributeValue>): ReadAttribute =>
	(key) =>
		values[key]

it("http status policy", () => {
	// matches codes and inclusive ranges
	expect.soft(inStatusRanges(503, [[500, 599]])).toBe(true)
	expect.soft(inStatusRanges(429, [429])).toBe(true)
	expect.soft(inStatusRanges(404, [[500, 599], 429])).toBe(false)

	// reads the current and the legacy status key
	expect.soft(responseStatus(attributes({ "http.response.status_code": 502 }))).toBe(502)
	expect.soft(responseStatus(attributes({ "http.status_code": "404" }))).toBe(404)
	expect.soft(responseStatus(attributes({}))).toBeUndefined()

	// types the error by the status code alone
	expect.soft(httpErrorType(503)).toEqual({ "error.type": "503" })
	expect.soft(httpErrorType("TypeError")).toEqual({ "error.type": "TypeError" })
})

it("header capture", () => {
	// never keeps credential headers, even when listed
	expect
		.soft(resolveHeaderCapture({ request: ["Authorization", "X-Request-Id"], response: ["set-cookie"] }))
		.toEqual({
			request: ["x-request-id"],
			response: [],
		})

	// keeps only allowlisted header attributes, as string arrays
	const capture = resolveHeaderCapture({ response: ["x-cache"] })
	expect.soft(filterHeaderAttribute(capture, "http.response.header.x-cache", "HIT")).toEqual(["HIT"])
	expect.soft(filterHeaderAttribute(capture, "http.response.header.server", "nginx")).toBeUndefined()
	expect.soft(filterHeaderAttribute(capture, "http.request.header.x-cache", "HIT")).toBeUndefined()
	expect.soft(filterHeaderAttribute(capture, "url.full", "https://a.test")).toBe("https://a.test")
})
