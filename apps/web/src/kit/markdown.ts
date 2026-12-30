import { Effect, Option, Schema, Array as Arr } from "effect"
import { MarkdownDocument } from "./markdown-document"

// The one markdown parse every page uses (chat, agent sessions, issue comments). Streamdown has no
// directives, so this wrapper runs `./markdown-parse` with `directives: false` rather than rewriting
// colons in source text (keeping timestamps like `14:03` and quoted/indented code verbatim).

/** A parsed body; `null` when the text holds a construct the vocabulary rejects (raw HTML). */
export const ParsedMarkdown = Schema.Struct({
	text: Schema.String,
	document: Schema.NullOr(MarkdownDocument),
})

export type ParsedMarkdown = typeof ParsedMarkdown.Type

/** The remark pipeline threw on a text. */
export class MarkdownParseError extends Schema.TaggedError<MarkdownParseError>()(
	"@maple/web/kit/MarkdownParseError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

class MarkdownParserLoadError extends Schema.TaggedError<MarkdownParserLoadError>()(
	"@maple/web/kit/MarkdownParserLoadError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const unparsed = (texts: ReadonlyArray<string>): Array<ParsedMarkdown> =>
	Arr.map(texts, (text) => ({ text, document: null }))

type ParserModule = Pick<typeof import("./markdown-parse"), "parseMarkdown">

/**
 * Each text parsed by the remark pipeline `load` imports; a rejected text parses to `null`. A
 * parser chunk that fails to load (a tab on a superseded build) leaves every text plain.
 */
export const parseMarkdownTextsWith =
	(load: () => Promise<ParserModule>) =>
	(
		texts: ReadonlyArray<string>,
		options?: Readonly<{ keepsUnknownAsTyped?: boolean }>,
	): Effect.Effect<Array<ParsedMarkdown>> =>
		Effect.tryPromise({
			try: load,
			catch: (cause) =>
				new MarkdownParserLoadError({ message: "Couldn't load the markdown parser", cause }),
		}).pipe(
			Effect.tapError((error) => Effect.logWarning(error.message)),
			Effect.matchEffect({
				onFailure: () => Effect.succeed(unparsed(texts)),
				onSuccess: ({ parseMarkdown }) =>
					Effect.forEach(texts, (text) =>
						Effect.try({
							try: () => parseMarkdown(text, { ...options, directives: false }),
							catch: (cause) =>
								new MarkdownParseError({
									message: "The remark pipeline rejected the text",
									cause,
								}),
						}).pipe(
							Effect.map((document): ParsedMarkdown => ({
								text,
								document: Option.getOrNull(document),
							})),
							Effect.orElseSucceed((): ParsedMarkdown => ({ text, document: null })),
						),
					),
			}),
		)

/** `parseMarkdownTextsWith` the lazily imported parser chunk. */
export const parseMarkdownTexts = parseMarkdownTextsWith(() => import("./markdown-parse"))
