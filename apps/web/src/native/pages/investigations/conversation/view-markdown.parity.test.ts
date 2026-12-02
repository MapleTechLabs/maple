// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parseMarkdown } from "@foldkit/markdown/vite"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { chatMarkdownOverrides } from "../../../../page/investigations/conversation/kit/view-markdown"
import { messageResponse } from "../../../../page/kit/message-response"
import { MessageResponse } from "../../../kit/MessageResponse"
import { highlight, highlightKey } from "./code-highlight"
import { held, nulls, pair } from "./parity-pairs"
import { ChatMarkdownOverrides } from "./view-markdown"

const NOW = Date.parse("2026-10-01T12:00:00.000Z")

const fence = (body: unknown) => `\`\`\`chart\n${JSON.stringify(body)}\n\`\`\``

const SERIES = {
	data: [
		{ bucket: "2026-10-01T11:00:00Z", series: { checkout: 120, payments: 40 } },
		{ bucket: "2026-10-01T11:30:00Z", series: { checkout: 180, payments: 35 } },
	],
}

const TEXT = Arr.join(
	[
		"Here is what I found.",
		"| trace | service | duration | severity | status | count | note |",
		"|---|---|---|---|---|---|---|",
		"| 4bf92f3577b34da6a3ce929d0e0e4736 | checkout | 1820ms | ERROR | 503 | 12 | [link](https://x.example) |",
		"| abc | unknown-svc | 4ms | info | 200 | 1 | plain |",
		fence({
			type: "ranked",
			title: "Top errors",
			unit: "count",
			data: [{ name: "Timeout", value: 312 }],
		}),
		fence({ type: "bar", title: "Errors", ...SERIES }),
		fence({ type: "line", unit: "ms", ...SERIES }),
		fence({ type: "area", ...SERIES }),
		"```chart\nnot a chart\n```",
		"```ts\nconst x = 1\n```",
	],
	"\n\n",
)

const CODE_KEY = highlightKey("ts", "const x = 1")

const charts = (isRuntimeReady: boolean) => ({
	charts: {},
	theme: isRuntimeReady ? {} : null,
	isRuntimeReady,
	nowMs: NOW,
	timeZone: "UTC",
	onChart: (id: string, message: unknown) => ({ id, message }),
})

const code = (highlighted: boolean) => ({
	highlights: highlighted ? { [CODE_KEY]: highlight("ts", "const x = 1") } : {},
	onCopy: (value: string) => ({ copy: value }),
	onDownload: (value: string, language: string) => ({ download: value, language }),
})

const SERVICES: ReadonlySet<string> = new Set(["checkout"])

describe("chat markdown parity", () => {
	const document = parseMarkdown(TEXT)

	it.each([false, true])("draws tables, chart fences and code (runtime ready %s)", async (ready) => {
		expect(
			await held(`markdown-${ready}`, [
				pair(
					(h) =>
						messageResponse(
							h,
							document,
							TEXT,
							"text-sm",
							undefined,
							chatMarkdownOverrides(h, SERVICES, charts(ready), code(ready)),
						),
					(h) =>
						MessageResponse(
							h,
							document,
							TEXT,
							"text-sm",
							undefined,
							ChatMarkdownOverrides(h, SERVICES, charts(ready), code(ready)),
						),
				),
			]),
		).toEqual(nulls(1))
	})
})
