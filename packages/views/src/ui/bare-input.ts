import { cn } from "@maple/ui/lib/utils"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { BARE_INPUT_BASE } from "./bare-input.helpers"
export { BARE_INPUT_BASE } from "./bare-input.helpers"

/** `BareInput`: a text input with no box of its own, for a field whose box is drawn around it (a tag editor's draft beside its chips). */
export type BareInputOptions<M> = Readonly<{
	id?: string
	className?: string
	attributes?: ReadonlyArray<Attribute<M>>
}>

export const bareInput = <M>(h: HtmlBuilder<M>, options: BareInputOptions<M>): Html =>
	h.input([
		...(options.id === undefined ? [] : [h.Id(options.id)]),
		...(options.attributes ?? []),
		h.Class(cn(BARE_INPUT_BASE, options.className)),
		h.DataAttribute("slot", "bare-input"),
	])
