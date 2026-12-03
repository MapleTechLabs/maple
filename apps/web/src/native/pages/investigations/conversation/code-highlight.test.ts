import { Effect, Array as Arr, Record as Rec } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { parseMarkdownTexts } from "../../../model/kit/markdown"
import { highlight, highlightDocuments, highlightKey } from "./code-highlight"

const slots = (language: string, code: string) =>
	Arr.map(highlight(language, code).lines, (line) => Arr.map(line, (token) => [token.slot, token.content]))

describe("highlight", () => {
	beforeAll(() => Effect.runPromise(awaitHighlighter))

	it("tokenizes a fence by its language, resolving aliases and case", () => {
		const sql = slots("SQL", "SELECT a -- c")[0] ?? []
		expect(sql[0]).toEqual(["keyword", "SELECT "])
		expect(sql.at(-1)).toEqual(["comment", "-- c"])
		expect(slots("py", "def f(): pass")[0]?.[0]).toEqual(["keyword", "def "])
	})

	it("keeps an unknown language as plain text, one line per source line", () => {
		expect(slots("brainfuck", "if x\n\nreturn")).toEqual([
			[["foreground", "if x"]],
			[],
			[["foreground", "return"]],
		])
	})
})

describe("highlightDocuments", () => {
	beforeAll(() => Effect.runPromise(awaitHighlighter))

	it("colours each code fence of the parsed documents once, and leaves chart fences out", async () => {
		const parsed = await Effect.runPromise(
			parseMarkdownTexts([
				"```sql\nSELECT 1\n```\n\n```chart\n{}\n```",
				"- item\n\n  ```sql\n  SELECT 1\n  ```",
				"plain",
			]),
		)
		const colours = await Effect.runPromise(
			highlightDocuments(Arr.map(parsed, (entry) => entry.document)),
		)
		expect(Rec.keys(colours)).toEqual([highlightKey("sql", "SELECT 1")])
		expect(colours[highlightKey("sql", "SELECT 1")]).toEqual(highlight("sql", "SELECT 1"))
	})
})
