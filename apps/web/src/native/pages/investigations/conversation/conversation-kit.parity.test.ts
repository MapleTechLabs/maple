// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The chat's view pieces, each held to the Foldkit original it replaces.
import { effectUiHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { dotLoader } from "../../../../page/investigations/conversation/kit/dot-loader"
import { codeBlock } from "../../../../page/investigations/conversation/kit/view-code"
import { composer, failureNotice } from "../../../../page/investigations/conversation/kit/view-composer"
import { highlight, highlightKey } from "./code-highlight"
import { CodeBlock } from "./view-code"
import { Composer, FailureNotice } from "./view-composer"
import { DotLoader } from "./view-dot-loader"

// Foldkit's Streamdown glyph also carried `size="14"`, which no SVG reads; the port drops it.
const withoutGlyphSize = (html: string) => Str.replaceAll(' size="14"', "")(html)

/** Each pair's Foldkit and Effect UI HTML compared: `null` where they match. */
export const differences = (
	pairs: ReadonlyArray<readonly [Parameters<typeof foldkitHtml>[0], Parameters<typeof effectUiHtml>[0]]>,
): Promise<ReadonlyArray<string | null>> =>
	Promise.all(
		Arr.map(pairs, async ([foldkit, effectUi]) => {
			const [want, got] = await Promise.all([foldkitHtml(foldkit), effectUiHtml(effectUi)])
			return firstDifference(withoutGlyphSize(want), got)
		}),
	)

const nulls = (count: number) => Arr.makeBy(count, () => null)

const CODE = "const x = 1\n\nconsole.log(x)\n"

const codeHost = (highlighted: boolean) => ({
	highlights: highlighted ? { [highlightKey("ts", CODE)]: highlight("ts", CODE) } : {},
	onCopy: (code: string) => ({ copy: code }),
	onDownload: (code: string, language: string) => ({ download: code, language }),
})

describe("chat kit parity", () => {
	it("draws the dot loader, labelled and not", async () => {
		const options = [{}, { label: "Thinking", color: "red", className: "size-4" }] as const
		expect(
			await differences(
				Arr.map(
					options,
					(option) => [(h) => dotLoader(h, option), (h) => DotLoader(h, option)] as const,
				),
			),
		).toEqual(nulls(2))
	})

	it("draws a code block, plain and highlighted", async () => {
		expect(
			await differences(
				Arr.map(
					[false, true],
					(highlighted) =>
						[
							(h) => codeBlock(h, codeHost(highlighted), CODE, "ts"),
							(h) => CodeBlock(h, codeHost(highlighted), CODE, "ts"),
						] as const,
				),
			),
		).toEqual(nulls(2))
	})

	it("draws the composer in each status, and the failure notices", async () => {
		const base = {
			textareaId: "chat-1",
			draft: "why is checkout slow",
			placeholder: "Ask a follow-up",
			onStop: undefined,
			isDisabled: false,
			onInput: (text: string) => ({ text }),
			onSubmit: { submit: true },
		}
		const composers = Arr.map(
			[
				{ ...base, status: "ready" as const },
				{ ...base, status: "streaming" as const, onStop: { stop: true } },
				{ ...base, status: "submitted" as const },
				{ ...base, status: "error" as const, isDisabled: true },
			],
			(options) => [(h) => composer(h, options), (h) => Composer(h, options)] as const,
		)
		const notices = Arr.map(
			[
				{ text: ["Response failed: ", "boom"], actionLabel: "Continue", onAction: { go: 1 } },
				{
					text: ["Message not sent: ", "offline"],
					actionLabel: "Try again",
					onAction: { go: 2 },
					truncateTitle: "Message not sent: offline",
				},
			],
			(options) => [(h) => failureNotice(h, options), (h) => FailureNotice(h, options)] as const,
		)
		expect(await differences([...composers, ...notices])).toEqual(nulls(6))
	})
})
