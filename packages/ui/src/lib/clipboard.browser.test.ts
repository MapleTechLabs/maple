import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Option } from "effect"

import { openPendingClipboardWrite, writeClipboardFallback, writeClipboardText } from "./clipboard"

let execCommand: ReturnType<typeof vi.fn>

beforeEach(() => {
	execCommand = vi.fn(() => true)
	Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand })
})

afterEach(() => {
	vi.restoreAllMocks()
	Reflect.deleteProperty(navigator, "clipboard")
})

describe("writeClipboardFallback", () => {
	it("copies through a textarea and leaves no node behind", () => {
		const before = document.body.childNodes.length
		let seen: HTMLTextAreaElement | undefined
		execCommand.mockImplementation(() => {
			// The element only exists for the duration of the call — capture it now
			// or the assertions below have nothing to check.
			seen = document.body.querySelector("textarea") ?? undefined
			return true
		})

		expect(writeClipboardFallback("maple")).toBe(true)
		expect(seen?.value).toBe("maple")
		expect(seen?.getAttribute("readonly")).toBe("")
		expect(document.body.childNodes.length).toBe(before)
		expect(document.body.querySelector("textarea")).toBeNull()
	})

	it("restores the user's selection instead of stealing the caret", () => {
		const paragraph = document.createElement("p")
		paragraph.textContent = "selected text"
		document.body.appendChild(paragraph)
		const range = document.createRange()
		range.selectNodeContents(paragraph)
		const selection = document.getSelection()!
		selection.removeAllRanges()
		selection.addRange(range)

		writeClipboardFallback("maple")

		expect(selection.rangeCount).toBe(1)
		expect(selection.getRangeAt(0).startContainer).toBe(paragraph)
		paragraph.remove()
	})

	it("reports failure and still removes the textarea when execCommand throws", () => {
		execCommand.mockImplementation(() => {
			throw new Error("blocked")
		})

		expect(writeClipboardFallback("maple")).toBe(false)
		expect(document.body.querySelector("textarea")).toBeNull()
	})
})

describe("writeClipboardText", () => {
	it("prefers navigator.clipboard when it resolves", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined)
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

		expect(await writeClipboardText("maple")).toBe(true)
		expect(writeText).toHaveBeenCalledWith("maple")
		expect(execCommand).not.toHaveBeenCalled()
	})

	it("falls back when the clipboard API rejects", async () => {
		const writeText = vi.fn().mockRejectedValue(new Error("denied"))
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

		expect(await writeClipboardText("maple")).toBe(true)
		expect(execCommand).toHaveBeenCalledWith("copy")
	})

	it("falls back when the clipboard API is missing (insecure origin)", async () => {
		expect(await writeClipboardText("maple")).toBe(true)
		expect(execCommand).toHaveBeenCalledWith("copy")
	})

	it("refuses an empty value without touching the clipboard", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined)
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

		expect(await writeClipboardText("")).toBe(false)
		expect(writeText).not.toHaveBeenCalled()
		expect(execCommand).not.toHaveBeenCalled()
	})
})

describe("openPendingClipboardWrite", () => {
	it("starts the write at once, before the text exists, and the write carries the filled text", async () => {
		const items: Array<ClipboardItem> = []
		const write = vi.fn((written: Array<ClipboardItem>) => {
			items.push(...written)
			return Promise.resolve()
		})
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } })

		const pending = openPendingClipboardWrite()
		// Safari keeps the gesture only for a write that starts synchronously in the click.
		expect(write).toHaveBeenCalledTimes(1)

		pending.fill("maple prompt")
		const blob = await items[0]!.getType("text/plain")
		expect(await blob.text()).toBe("maple prompt")
		expect(await Option.getOrThrow(pending.written)).toBe(true)
	})

	it("gives the write nothing when there is no text, so the clipboard keeps what it has", async () => {
		const items: Array<ClipboardItem> = []
		// As a browser does: the write fails with the content.
		const write = vi.fn((written: Array<ClipboardItem>) => {
			items.push(...written)
			return written[0]!.getType("text/plain").then(() => undefined)
		})
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } })

		const pending = openPendingClipboardWrite()
		pending.cancel()
		expect(await Option.getOrThrow(pending.written)).toBe(false)
	})

	it("reports a write the browser refused", async () => {
		const write = vi.fn(() => Promise.reject(new DOMException("denied", "NotAllowedError")))
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } })

		const pending = openPendingClipboardWrite()
		pending.fill("maple prompt")
		expect(await Option.getOrThrow(pending.written)).toBe(false)
	})

	it("leaves no unhandled rejection when a write the browser refused is cancelled", async () => {
		const unhandled = vi.fn((event: PromiseRejectionEvent) => event.preventDefault())
		window.addEventListener("unhandledrejection", unhandled)
		const write = vi.fn(() => Promise.reject(new DOMException("denied", "NotAllowedError")))
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } })
		// The one of a browser looks at its content by itself in some versions.
		vi.stubGlobal("ClipboardItem", class {})

		const pending = openPendingClipboardWrite()
		pending.cancel()
		expect(await Option.getOrThrow(pending.written)).toBe(false)
		await new Promise((resolve) => setTimeout(resolve, 20))
		window.removeEventListener("unhandledrejection", unhandled)
		vi.unstubAllGlobals()
		expect(unhandled).not.toHaveBeenCalled()
	})

	it("opens nothing where the clipboard cannot write items, so the caller writes later", () => {
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: {} })

		const pending = openPendingClipboardWrite()
		pending.fill("maple prompt")
		expect(Option.isNone(pending.written)).toBe(true)
	})
})
