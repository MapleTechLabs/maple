// The transcript rows' caching, collapse and markdown, as the Foldkit `session.scene` test checked them.
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { buildLargeSessionFixture } from "../../../../lab/agent-transcript-fixture"
import { toWire } from "../../../../lab/session-lab"
import { sessionDataOf } from "./data"
import { initialSessionModel } from "./SessionPage"
import { STORY_SESSION } from "./story-kit"
import { transcriptMarkdown, transcriptRows } from "./transcript-rows"

const data = sessionDataOf(
	{ data: toWire(buildLargeSessionFixture(3), STORY_SESSION), nextCursor: null },
	[],
	"complete",
)
const model = initialSessionModel({ view: "transcript" })

describe("agent session transcript rows", () => {
	it("the session's turns are built once per page change, not on every scroll tick", () => {
		const first = { data: data.spans, nextCursor: null }
		expect(sessionDataOf(first, [], "complete")).toBe(sessionDataOf(first, [], "complete"))
		expect(sessionDataOf(first, [], "loading")).not.toBe(sessionDataOf(first, [], "complete"))
	})

	it("the rows are read once per filter and collapse, not on every scroll tick", () => {
		const rows = transcriptRows(model, data)
		expect(rows.length).toBeGreaterThan(0)
		const window = { items: [{ index: 0, start: 0, end: 40 }], totalSize: 40, scrollMargin: 0 }
		const scrolled = { ...model, lists: { ...model.lists, transcriptWindow: window } }
		expect(transcriptRows(scrolled, data)).toBe(rows)
		expect(transcriptRows({ ...scrolled, query: "Bash" }, data)).not.toBe(rows)
	})

	it("collapsing a turn keeps its header and drops its body", () => {
		const rows = transcriptRows(model, data)
		const header = Option.getOrUndefined(
			Arr.findFirst(rows, (row) => (row.kind === "turn" ? Option.some(row) : Option.none())),
		)
		const collapsed = transcriptRows({ ...model, collapsedTurns: [header?.turn.id ?? ""] }, data)
		expect(Arr.map(collapsed, (row) => row.key)).toContain(header?.key)
		expect(collapsed.length).toBeLessThan(rows.length)
	})

	it("showing a body raw drops its markdown from the parses the transcript asks for", () => {
		const rows = transcriptRows(model, data)
		const texts = transcriptMarkdown([], rows)
		const shown = Arr.findFirst(
			rows,
			(row) =>
				(row.kind === "user" || row.kind === "assistant" || row.kind === "prompt") &&
				transcriptMarkdown([`${row.key}:raw`], rows).length < texts.length,
		)
		expect(Option.isSome(shown)).toBe(true)
		const rawKey = `${Option.getOrElse(
			Option.map(shown, (row) => row.key),
			() => "",
		)}:raw`
		expect(transcriptMarkdown([rawKey], rows).length).toBe(texts.length - 1)
		expect(transcriptMarkdown([], rows)).toEqual(texts)
	})
})
