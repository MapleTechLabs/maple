// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The transcript's blocks, mounted, held to the Foldkit view's baselines (`__parity__/transcript-rows*.html`).
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { parseMarkdownTexts } from "../../../../page/kit/markdown"
import { hostOf } from "./Bodies"
import { SessionMessage } from "./messages"
import { sessionDataOf } from "./data"
import { initialSessionModel } from "./SessionPage"
import { SESSION_NOW, spansOf } from "./states"
import { Transcript } from "./Transcript"
import { transcriptMarkdown, transcriptRows } from "./transcript-rows"
import { allRowsWindow, openKeysOf, ROWS_STATES } from "./transcript-states"

/**
 * Intended difference: a tool card's look is the kit Panel's `tone` and `edge` options now, which the
 * Panel writes tone first; the Foldkit card passed both as one class string, edge first. Same classes.
 */
const panelOrder = (html: string) =>
	Str.replace(
		/rounded-md border bg-card border-border"/g,
		'rounded-md border border-border bg-card"',
	)(
		Str.replace(
			/rounded-md border bg-surface-sunken border-transparent /g,
			"rounded-md border border-transparent bg-surface-sunken ",
		)(html),
	)

// Highlighted code is drawn once the highlighter loaded, so no state depends on load timing.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("agent session transcript rows parity", () => {
	it.each(ROWS_STATES)("draws %s", async (name, state) => {
		const data = sessionDataOf({ data: spansOf("findings"), nextCursor: null }, [], "complete")
		const entered = initialSessionModel({ view: "transcript" })
		const base = { ...entered, options: { ...entered.options, showPayloads: state.showPayloads } }
		const rows = transcriptRows(base, data)
		const openRows = openKeysOf(rows, state)
		const model = { ...base, openRows }
		const parsed = await Effect.runPromise(parseMarkdownTexts(transcriptMarkdown(openRows, rows)))
		const documents = new Map(Arr.map(parsed, ({ text, document }) => [text, document] as const))
		const Probe = Html.component({
			name: "TranscriptProbe",
			model: Schema.Struct({}),
			message: SessionMessage,
		}).make({
			init: () => ({}),
			update: ($) => $.model,
			view: (h) =>
				Transcript(h, {
					model,
					lists: { ...model.lists, transcriptWindow: allRowsWindow(rows) },
					data,
					host: hostOf(model, (text) => documents.get(text) ?? null),
					openSpanId: undefined,
					timeZone: "UTC",
					nowMs: SESSION_NOW,
				}),
		})
		const html = await componentHtml(Probe, {}, Layer.empty)
		await expect(panelOrder(html)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
