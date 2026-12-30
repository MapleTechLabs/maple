/** An incident update's message as the public page renders it, so the editor shows what visitors read. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { parseUpdateBody, type UpdateBlock, type UpdateInline } from "@maple/status-page"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"

/** The public page's update markup: paragraphs, lists, code and links. */
const UPDATE_BODY_CLASS =
	"space-y-2 text-sm text-foreground-soft [&_a]:text-primary [&_a]:underline [&_code]:font-mono [&_code]:text-xs [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5"

const inline = <M>(h: Html.H<M>, run: UpdateInline): View.Content<M> | string => {
	switch (run._tag) {
		case "Text":
			return run.text
		case "Code":
			return h.code(run.text)
		case "Link":
			return h.a.attrs({ href: run.href, rel: "noopener nofollow ugc" }).children(run.label)
		case "Strong":
			return h.strong(line(h, run.children))
		case "Em":
			return h.em(line(h, run.children))
	}
}

const line = <M>(h: Html.H<M>, runs: ReadonlyArray<UpdateInline>) => Arr.map(runs, (run) => inline(h, run))

const block = <M>(h: Html.H<M>, { kind, lines }: UpdateBlock) => {
	if (kind === "p")
		return h.p(Arr.flatMap(lines, (runs, index) => [...(index === 0 ? [] : [h.br]), ...line(h, runs)]))
	const items = Arr.map(lines, (runs) => h.li(line(h, runs)))
	return kind === "ul" ? h.ul(items) : h.ol(items)
}

/** The update's message as visitors read it. */
export const UpdateBody = <M>(h: Html.H<M>, body: string, className?: string) =>
	h.div
		.attrs({ class: cn(UPDATE_BODY_CLASS, className), "data-slot": "update-body" })
		.children(Arr.map(parseUpdateBody(body), (parsed) => block(h, parsed)))
