import * as Gen from "@maple/oracle/gen"
import { describe, expect, it } from "vitest"
import { type ErrorFilterHint, frameUrls, makeErrorFilter } from "./error-filters"

/** Stack-ish text: the characters the frame parser branches on, mixed with anything. */
const stackLine = Gen.text({
	unit: Gen.oneOf(
		Gen.pick(["(", ")", "@", ":", "/", " ", "at ", "https://", "1", "\t"]),
		Gen.text({ maxLength: 3 }),
	),
	maxLength: 60,
})
const stack = Gen.map(Gen.array(stackLine, { maxLength: 30 }), (lines) => lines.join("\n"))

const hint: ErrorFilterHint = { source: "captureException", originalError: undefined }

describe("frameUrls", () => {
	it("never throws, and every url it returns is a scheme url without spaces or parens", () => {
		Gen.assert(stack, (text) => {
			for (const url of frameUrls(text)) {
				expect(url).toMatch(/^[a-z][\w+.-]*:\/\//i)
				expect(url).not.toMatch(/[\s()]/)
			}
		})
	})

	it("reads the url of each well-formed frame, in order", () => {
		const url = Gen.filter(Gen.webPath, (u) => !/[\s()@]/.test(u))
		Gen.assert(
			Gen.array(Gen.all([url, Gen.int(0, 9999), Gen.int(0, 9999)]), { maxLength: 8 }),
			(frames) => {
				const text = frames
					.map(([u, line, col], i) =>
						i % 2 === 1 ? `fn@${u}:${line}:${col}` : `    at f (${u}:${line}:${col})`,
					)
					.join("\n")
				expect(frameUrls(text)).toEqual(frames.map(([u]) => u))
			},
		)
	})

	it("stays linear on hostile stacks", () => {
		// Shapes that make a backtracking pattern go polynomial: long runs of the delimiters.
		const hostile = [
			"(".repeat(200_000),
			`at ${":1".repeat(100_000)}`,
			`${"@".repeat(100_000)}:1:1`,
			`https://${"a:".repeat(100_000)}x)`,
			Array.from({ length: 50_000 }, () => "at (x:1").join("\n"),
		]
		for (const text of hostile) {
			const started = performance.now()
			frameUrls(text)
			expect(performance.now() - started).toBeLessThan(500)
		}
	})
})

describe("makeErrorFilter", () => {
	it("answers the same on repeated calls with stateful g/y patterns", () => {
		Gen.assert(
			Gen.all([Gen.text(), Gen.pick(["g", "y", "gy", ""]), Gen.text({ maxLength: 4 })]),
			([message, flags, needle]) => {
				const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
				const filter = makeErrorFilter({
					ignore: [new RegExp(escaped, flags)],
					defaultFilters: false,
				})
				const error = new Error(message)
				const first = filter(error, hint)
				expect(filter(error, hint)).toBe(first)
				expect(filter(error, hint)).toBe(first)
			},
		)
	})

	it("keeps the error when beforeCapture throws, whatever it throws", () => {
		Gen.assert(Gen.all([Gen.unknownValue, Gen.text()]), ([thrown, message]) => {
			const filter = makeErrorFilter({
				defaultFilters: false,
				beforeCapture: () => {
					throw thrown
				},
			})
			expect(filter(new Error(message), hint)).toBe(true)
		})
	})
})
