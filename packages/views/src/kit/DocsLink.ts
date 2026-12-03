// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { textLinkClass } from "../ui/text-link.helpers"
import { Icon } from "./Icon"

// `DocsLink` (Effect UI): a docs link under an empty state, muted text and an external-link glyph
// opening in a new tab, as `../ui/docs-link`.

export const DocsLink = <M>(h: Html.H<M>, href: string, label = "Read the docs") =>
	h.a
		.attrs({
			class: textLinkClass("muted", false, "gap-1.5 text-sm"),
			href,
			target: "_blank",
			rel: "noopener noreferrer",
		})
		.children(label, Icon(h, "ExternalLinkIcon", { size: 12 }))
