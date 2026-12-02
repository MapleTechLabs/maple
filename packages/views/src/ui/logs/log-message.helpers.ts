import { stripAnsi } from "@maple/ui/lib/strip-ansi"
import { Option, String as Str } from "effect"
import { memoizeByText, prettyJson } from "../../lib/display-text"

// The framework-free part of `./log-message`: what Effect UI code takes from it.

// The log detail hero's message, shared by the dashboard and Maple Local. Collapsed it builds only
// the preview lines; expanded it scrolls inside a capped box, so a huge body never takes the sheet.

const LONG_CHARS = 280

export type LogMessage = Readonly<{
	/** ANSI stripped, JSON re-indented. */
	formatted: string
	isJson: boolean
	/** Long enough to collapse behind "Show full message". */
	isLong: boolean
	/** What a copy carries: pretty JSON only when it is the original bytes reformatted. */
	copyValue: string
}>

export const logMessageOf: (rawBody: string) => LogMessage = memoizeByText((rawBody) => {
	const body = stripAnsi(rawBody)
	const pretty = prettyJson(body)
	const formatted = Option.getOrElse(pretty, () => body)
	return {
		formatted,
		isJson: Option.isSome(pretty),
		isLong: formatted.length > LONG_CHARS || Str.includes("\n")(formatted),
		copyValue: Option.isSome(pretty) && body === rawBody ? formatted : rawBody,
	}
})

const CHARS = new Intl.NumberFormat("en-US")

/** The truncation note's classes, shared with the Effect UI port. */
export const TRUNCATION_NOTE_CLASS = "my-2 text-3xs text-muted-foreground"

/** The truncation note's sentence, shared with the Effect UI port. */
export const truncationNoteText = (shown: number, total: number): string =>
	`Showing the first ${CHARS.format(shown)} of ${CHARS.format(total)} characters. Copy it to get all of it.`
