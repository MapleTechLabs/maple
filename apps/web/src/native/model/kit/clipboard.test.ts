import { describe, expect, it } from "vitest"
import { PageOutMessage } from "../contract"
import { copyToast } from "./clipboard"

const titleOf = (out: PageOutMessage): string | undefined =>
	out._tag === "RequestedToast" ? out.title : undefined

describe("copyToast", () => {
	it("titles a finished copy in sentence case, whatever case the label is in", () => {
		expect(titleOf(copyToast("message", true))).toBe("Message copied")
		expect(titleOf(copyToast("error as an AI prompt", true))).toBe("Error as an AI prompt copied")
		expect(titleOf(copyToast("trace ID", true))).toBe("Trace ID copied")
		expect(titleOf(copyToast(undefined, true))).toBe("Copied to clipboard")
	})

	it("keeps the label mid-sentence when the copy fails", () => {
		expect(titleOf(copyToast("Source token", false))).toBe("Couldn't copy source token")
	})
})
