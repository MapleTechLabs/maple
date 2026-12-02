// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import {
	borderedBoxClass,
	type BorderedBoxOptions as FoldkitBorderedBoxOptions,
} from "../ui/bordered-box.helpers"

// `BorderedBox` (Effect UI): a rounded bordered box around a list, table or band, as
// `../ui/bordered-box`.

export { borderedBoxClass } from "../ui/bordered-box.helpers"

export type BorderedBoxOptions = FoldkitBorderedBoxOptions & Readonly<{ as?: "div" | "section" | undefined }>

export const BorderedBox = <M>(h: Html.H<M>, options: BorderedBoxOptions) =>
	(options.as === "section" ? h.section : h.div).class(borderedBoxClass(options))
