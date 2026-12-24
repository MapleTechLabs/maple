import { Number as Num, Array as Arr, String as Str } from "effect"
/**
 * Standard markdown → Slack's mrkdwn.
 *
 * Its own module because it is the one part of this connector with real logic in it, and because
 * the two dialects disagree in a way that is easy to get subtly wrong: `*text*` is ITALIC in
 * markdown and BOLD in mrkdwn, so a naive pass-through turns every emphasis in a model's answer
 * into the wrong one. Everything here is pure and covered by `mrkdwn.test.ts`.
 *
 * Verified against Slack's "Formatting message text" documentation:
 *
 *   *bold*  _italic_  ~strike~  `code`  ```block```  > quote  <url|label>  <@U123>
 *
 * mrkdwn has NO headings and NO tables, which is why both are rewritten into something that is
 * still readable rather than left to render as their own source.
 */

/**
 * `&`, `<` and `>` are Slack's control characters, and the escape must happen BEFORE any link is
 * built — afterwards it would escape the link's own angle brackets.
 *
 * It is also what stops a turn from paging a workspace: `<!channel>`, `<!here>` and a raw
 * `<@U123>` quoted out of a log all become inert text, so an agent that read somebody's message
 * back cannot notify a company with it.
 */
export const escapeMrkdwn = (text: string): string =>
	Str.replaceAll(">", "&gt;")(Str.replaceAll("<", "&lt;")(Str.replaceAll("&", "&amp;")(text)))

/** ```` ```lang ```` … ```` ``` ````, indented or not (a block inside a list is). mrkdwn keeps the fence, and drops the language tag. */
const FENCE = /^\s*```/
/** Only a bare fence closes: ```` ```sql ```` inside a block is its text. */
const CLOSING_FENCE = /^\s*```+\s*$/

/** `| a | b |` — a table only when a delimiter row (`| --- | --- |`) follows the header. */
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_DELIMITER = /^\s*\|[\s:|-]+\|\s*$/

/**
 * Put back the one `>` that carries meaning: a blockquote marker at the head of a line.
 *
 * The escape runs over the whole document before any line is read, which is what makes a quoted
 * `<!channel>` inert — but it also flattens every `> quote`, a form mrkdwn does have. Restoring it
 * only at the start of a line is the narrow exception: nothing further into the text can be a
 * blockquote, so nothing further into the text is un-escaped.
 */
const unescapeQuote = (line: string): string => Str.replace(/^(\s*)&gt;/u, "$1>")(line)

const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/
/** `- `, `* ` or `+ ` at the head of a line, with its indent kept. */
const BULLET = /^(\s*)[-*+]\s+/

/**
 * Stands in for bold's markers between the two emphasis rules. A control character, so no escaped
 * text can contain one and nothing a model writes can be mistaken for it.
 */
const BOLD_MARK = "\u0001"

/**
 * Inline conversions, in the only order that works.
 *
 * Bold before italic, because `**a**` contains `*a*` and the italic rule would eat its markers
 * first. Links before both, so a label's own emphasis is converted inside the label rather than
 * around a half-built `<url|…>`.
 */
const applyInline = (text: string): string =>
	Str.replaceAll(
		BOLD_MARK,
		"*",
	)(
		Str.replace(
			/~~([^~]+)~~/gu,
			"~$1~",
		)(
			Str.replace(
				/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/gu,
				"$1_$2_",
			)(
				Str.replace(
					/__([^_]+)__/gu,
					`${BOLD_MARK}$1${BOLD_MARK}`,
				)(
					Str.replace(
						/\*\*([^*]+)\*\*/gu,
						`${BOLD_MARK}$1${BOLD_MARK}`,
					)(
						text
							// `![alt](url)` and `[label](url)`. The image form is the same link — Slack unfurls what it
							// can from the URL, and an image Maple rendered arrives as an image BLOCK, not as markdown.
							// The angle brackets emitted here are LITERAL: the source's own were escaped one step
							// earlier, so nothing a model wrote can be mistaken for the link syntax built here.
							// @effect-diagnostics-next-line preferEffectString:off -- function replacer; Str.replace only takes a string
							.replace(
								/!?\[([^\]]*)\]\(([^()\s]+)\)/gu,
								(match: string, label: string, url: string) => {
									// `<…>` is not only link syntax on Slack: `<!channel>`, `<!here>`, `<!subteam^S…>` and
									// `<@U…>` are BROADCASTS. A markdown link's target is model-authored, so a link to
									// `!channel` would page a workspace through the one hole the escape above cannot
									// close — it emits these brackets itself. Only a real web address gets them.
									if (!/^(https?:\/\/|mailto:)/iu.test(url)) return match
									// Slack splits a link at its FIRST `|`, so a label carrying one would cut its own text.
									const text = Str.trim(Str.replaceAll("|", "/")(label))
									return text === "" ? `<${url}>` : `<${url}|${text}>`
								},
							),
					),
				),
			),
		),
	)

/**
 * Inline code spans are verbatim, so they are lifted out before the inline rules run and put back
 * afterwards. A model quoting `**` or `[x](y)` inside backticks means the characters.
 */
const CODE_SPAN = /`[^`\n]*`/gu
// oxlint-disable-next-line no-control-regex -- the mask around a lifted span is NUL, which no message text holds
const MASKED_SPAN = /\u0000(\d+)\u0000/gu

const convertInline = (line: string): string => {
	const spans: Array<string> = []
	// @effect-diagnostics-next-line preferEffectString:off -- function replacer; Str.replace only takes a string
	const masked = line.replace(CODE_SPAN, (span) => {
		spans.push(span)
		// A character sequence no markdown rule matches and no escaped text can contain, since NUL
		// is not producible by the escape above.
		return `\u0000${Num.decrement(spans.length)}\u0000`
	})
	// @effect-diagnostics-next-line preferEffectString:off -- function replacer; Str.replace only takes a string
	return applyInline(masked).replace(MASKED_SPAN, (_match, index: string) => spans[Number(index)] ?? "")
}

/** Where a table block ends: the first line that is no longer a row. */
const tableEnd = (lines: ReadonlyArray<string>, start: number): number => {
	let end = start
	while (end < lines.length && TABLE_ROW.test(lines[end] ?? "")) end = Num.increment(end)
	return end
}

/**
 * Convert one markdown document.
 *
 * Line-oriented rather than a parser: the input is what a model wrote into a chat message, the
 * output has to be readable rather than faithful, and a real markdown AST is a dependency this
 * package does not have and a bundle the bot Worker would have to carry.
 */
export const toMrkdwn = (markdown: string): string => {
	const lines = Str.split("\n")(escapeMrkdwn(markdown))
	const out: Array<string> = []
	let index = 0
	while (index < lines.length) {
		const line = lines[index] ?? ""
		if (FENCE.test(line)) {
			// Verbatim to the closing fence, or to the end when the model never wrote one.
			out.push("```")
			index = Num.increment(index)
			while (index < lines.length && !CLOSING_FENCE.test(lines[index] ?? "")) {
				out.push(lines[index] ?? "")
				index = Num.increment(index)
			}
			out.push("```")
			index = Num.increment(index)
			continue
		}
		if (TABLE_ROW.test(line) && TABLE_DELIMITER.test(lines[Num.increment(index)] ?? "")) {
			// mrkdwn has no table. A fenced block keeps the columns lined up, which is the only thing
			// a table was carrying; rendering the pipes as prose loses it.
			const end = tableEnd(lines, index)
			out.push("```", ...lines.slice(index, end), "```")
			index = end
			continue
		}
		const heading = HEADING.exec(line)
		if (heading !== null) {
			// The whole line becomes bold, so any bold INSIDE it is both redundant and broken —
			// mrkdwn does not nest `*`, and the markers would close the heading early.
			const text = Str.trim(Str.replaceAll("*", "")(convertInline(heading[2] ?? "")))
			out.push(text === "" ? "" : `*${text}*`)
			index = Num.increment(index)
			continue
		}
		out.push(convertInline(Str.replace(BULLET, "$1•  ")(unescapeQuote(line))))
		index = Num.increment(index)
	}
	return Arr.join(out, "\n")
}
