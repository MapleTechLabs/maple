import { describe, expect, it } from "vitest"
import { copiedTitle, copyFailedTitle } from "./clipboard"

describe("clipboard titles", () => {
	it("titles a finished copy in sentence case, whatever case the label is in", () => {
		expect(copiedTitle("message")).toBe("Message copied")
		expect(copiedTitle("error as an AI prompt")).toBe("Error as an AI prompt copied")
		expect(copiedTitle("trace ID")).toBe("Trace ID copied")
		expect(copiedTitle(undefined)).toBe("Copied to clipboard")
	})

	it("keeps the label mid-sentence when the copy fails", () => {
		expect(copyFailedTitle("Source token")).toBe("Couldn't copy source token")
		expect(copyFailedTitle(undefined)).toBe("Couldn't copy")
	})
})
