// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The chat's view pieces, each held to the Foldkit original it replaces.
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { dotLoader } from "../../../../page/investigations/conversation/kit/dot-loader"
import { codeBlock } from "../../../../page/investigations/conversation/kit/view-code"
import { composer, failureNotice } from "../../../../page/investigations/conversation/kit/view-composer"
import { highlight, highlightKey } from "./code-highlight"
import { held, nulls, pair } from "./parity-pairs"
import { CodeBlock } from "./view-code"
import { Composer, type ComposerOptions, FailureNotice } from "./view-composer"
import { DotLoader } from "./view-dot-loader"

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
			await held("dot-loader", 
				Arr.map(options, (option) =>
					pair(
						(h) => dotLoader(h, option),
						(h) => DotLoader(h, option),
					),
				),
			),
		).toEqual(nulls(2))
	})

	it("draws a code block, plain and highlighted", async () => {
		expect(
			await held("code-block", 
				Arr.map([false, true], (highlighted) =>
					pair(
						(h) => codeBlock(h, codeHost(highlighted), CODE, "ts"),
						(h) => CodeBlock(h, codeHost(highlighted), CODE, "ts"),
					),
				),
			),
		).toEqual(nulls(2))
	})

	it("draws the composer in each status, and the failure notices", async () => {
		const base: ComposerOptions<unknown> = {
			status: "ready",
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
			(options) =>
				pair(
					(h) => composer(h, options),
					(h) => Composer(h, options),
				),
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
			(options) =>
				pair(
					(h) => failureNotice(h, options),
					(h) => FailureNotice(h, options),
				),
		)
		expect(await held("composer", [...composers, ...notices])).toEqual(nulls(6))
	})
})
