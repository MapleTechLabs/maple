import { afterEach, describe, expect, it, vi } from "vitest"
import { addUrlSanitizer, redactUrl, resetUrlSanitizersForTests, scrubUrl } from "./url-privacy"

afterEach(() => {
	resetUrlSanitizersForTests()
	vi.unstubAllGlobals()
})

describe("redactUrl", () => {
	it("redacts credential-shaped query parameters and keeps the rest", () => {
		expect(redactUrl("https://app.test/reset?token=abc&tab=2")).toBe(
			"https://app.test/reset?token=REDACTED&tab=2",
		)
	})

	it("redacts implicit-flow tokens in the fragment but leaves hash routes alone", () => {
		expect(redactUrl("https://app.test/cb#access_token=abc&expires_in=3600")).toBe(
			"https://app.test/cb#access_token=REDACTED&expires_in=3600",
		)
		expect(redactUrl("https://app.test/#/settings")).toBe("https://app.test/#/settings")
		expect(redactUrl("https://app.test/#/reset?token=x&tab=2")).toBe(
			"https://app.test/#/reset?token=REDACTED&tab=2",
		)
		expect(redactUrl("https://app.test/#!/cb?code=x")).toBe("https://app.test/#!/cb?code=REDACTED")
	})

	it("covers provider reset links and presigned URLs", () => {
		expect(redactUrl("https://app.test/auth?mode=resetPassword&oobCode=abc")).toBe(
			"https://app.test/auth?mode=resetPassword&oobCode=REDACTED",
		)
		expect(redactUrl("https://app.test/confirm?token_hash=abc")).toBe(
			"https://app.test/confirm?token_hash=REDACTED",
		)
		expect(redactUrl("https://b.s3.test/o?X-Amz-Signature=abc&X-Amz-Expires=60")).toBe(
			"https://b.s3.test/o?X-Amz-Signature=REDACTED&X-Amz-Expires=60",
		)
		expect(redactUrl("https://b.s3.test/o?AWSAccessKeyId=AKIA&Signature=abc")).toBe(
			"https://b.s3.test/o?AWSAccessKeyId=REDACTED&Signature=REDACTED",
		)
	})

	it("keeps the host of a protocol-relative URL", () => {
		expect(redactUrl("//cdn.example.com/a?token=x")).toBe("//cdn.example.com/a?token=REDACTED")
	})

	it("keeps relative URLs relative", () => {
		expect(redactUrl("/api/login?password=hunter2")).toBe("/api/login?password=REDACTED")
		expect(redactUrl("api/items?page=2")).toBe("api/items?page=2")
	})

	it("returns unparseable and plain URLs untouched", () => {
		expect(redactUrl("https://app.test/plain")).toBe("https://app.test/plain")
		expect(redactUrl("")).toBe("")
	})
})

describe("scrubUrl", () => {
	it("runs host sanitizers after the default redaction and survives a throwing one", () => {
		addUrlSanitizer((url) => url.replace(/\/users\/\d+/, "/users/:id"))
		addUrlSanitizer(() => {
			throw new Error("broken")
		})
		expect(scrubUrl("https://app.test/users/42?code=x")).toBe("https://app.test/users/:id?code=REDACTED")
	})

	it("keeps a sanitizer until every SDK copy that registered it has let go", async () => {
		vi.resetModules()
		const other = await import("./url-privacy")
		expect(other.addUrlSanitizer).not.toBe(addUrlSanitizer)
		const hide = (url: string): string => url.replace("/private", "/hidden")

		const stopFirst = addUrlSanitizer(hide)
		const stopOther = other.addUrlSanitizer(hide)
		stopFirst()
		stopFirst()
		expect(scrubUrl("/private")).toBe("/hidden")
		stopOther()
		expect(scrubUrl("/private")).toBe("/private")
	})

	it("leaves a sanitizer an older SDK copy added, and counts afresh once that copy removed it", () => {
		const hide = (url: string): string => url.replace("/private", "/hidden")
		// An older copy knows only the set.
		const shared = new Set([hide])
		vi.stubGlobal("__MAPLE_URL_SANITIZERS__", shared)

		addUrlSanitizer(hide)()
		expect(scrubUrl("/private")).toBe("/hidden")

		const stopFirst = addUrlSanitizer(hide)
		shared.delete(hide)
		expect(scrubUrl("/private")).toBe("/hidden")
		const stopSecond = addUrlSanitizer(hide)
		stopFirst()
		expect(scrubUrl("/private")).toBe("/hidden")
		stopSecond()
		expect(scrubUrl("/private")).toBe("/private")
	})
})
