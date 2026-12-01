// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { tokenizeSql } from "../lib/sql-highlight"
import { CodeEditor } from "./CodeEditor"

// `SqlEditor` (Effect UI): a SQL textarea whose text is drawn, syntax-highlighted, by a `<pre>`
// laid under it, as `../ui/sql-editor`.

export type SqlEditorOptions<M> = Readonly<{
	id: string
	/** Accessible name ("SQL query"). */
	label: string
	value: string
	onInput: (value: string) => M
}>

export const SqlEditor = <M>(h: Html.H<M>, options: SqlEditorOptions<M>) =>
	CodeEditor(h, { ...options, tokens: tokenizeSql(options.value), size: "tall" })
