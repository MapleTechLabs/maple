import type * as Markdown from "@/native/model/kit/markdown-document"
import { Effect, Option, Schema, Array as Arr, Record as Rec } from "effect"
import { highlightTokens, isHighlighterReady } from "@maple/views/lib/highlight"

// A fenced block's tokens. Each token is coloured by its `--sh-<slot>` theme variable (`theme.css`);
// a language the highlighter does not know is plain text.

/** One token: its text and its palette slot (`keyword`, `string`, `comment`, ...). */
export const CodeToken = Schema.Struct({ content: Schema.String, slot: Schema.String })
export type CodeToken = typeof CodeToken.Type

export const HighlightedCode = Schema.Struct({ lines: Schema.Array(Schema.Array(CodeToken)) })
export type HighlightedCode = typeof HighlightedCode.Type

/** The fences that get coloured: every code block but a chart, at any depth. */
export const highlightedFences = (
	blocks: ReadonlyArray<Markdown.Block>,
): ReadonlyArray<{ readonly language: string; readonly code: string }> =>
	Arr.flatMap(blocks, (block) => {
		switch (block._tag) {
			case "CodeBlock": {
				const language = Option.getOrElse(block.maybeLanguage, () => "")
				return language === "chart" ? [] : [{ language, code: block.value }]
			}
			case "List":
				return Arr.flatMap(block.items, (item) => highlightedFences(item.blocks))
			case "Blockquote":
			case "Island":
				return highlightedFences(block.blocks)
			default:
				return []
		}
	})

/** The cache key of one fence: its language and source. */
export const highlightKey = (language: string, code: string): string => `${language}\n${code}`

/** A fence's tokens, by its language or an alias of one (`py`, `SQL`). */
export const highlight = (language: string, code: string): HighlightedCode => ({
	lines: highlightTokens(code, language),
})

/**
 * Every fence of the parsed documents, coloured one at a time with a background yield between, so
 * a long thread does not block a frame. None until the highlighter loaded: plain tokens are not kept.
 * Fences whose key is in `known` are already coloured in the model and are skipped.
 */
export const highlightDocuments = (
	documents: ReadonlyArray<Markdown.MarkdownDocument | null>,
	known: ReadonlySet<string> = new Set(),
): Effect.Effect<Record<string, HighlightedCode>> =>
	Effect.suspend(() =>
		isHighlighterReady()
			? Effect.forEach(
					Arr.dedupeWith(
						Arr.filter(
							Arr.flatMap(documents, (document) =>
								document === null ? [] : highlightedFences(document.blocks),
							),
							(fence) => !known.has(highlightKey(fence.language, fence.code)),
						),
						(
							a: { readonly language: string; readonly code: string },
							b: { readonly language: string; readonly code: string },
						) => a.language === b.language && a.code === b.code,
					),
					(fence) =>
						Effect.sync(
							() =>
								[
									highlightKey(fence.language, fence.code),
									highlight(fence.language, fence.code),
								] as const,
						).pipe(Effect.tap(() => Effect.yieldNowWith(1))),
				).pipe(Effect.map(Rec.fromEntries))
			: Effect.succeed({}),
	)
