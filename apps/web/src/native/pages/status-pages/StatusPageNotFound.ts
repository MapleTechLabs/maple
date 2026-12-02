// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { ResourceNotFound } from "../../kit/ResourceNotFound"
import { statusPagesHref } from "./api"

/** No status page has this id: the editor's and the viewer's not-found, with a way back to the list. */
export const StatusPageNotFound = <M>(h: Html.H<M>, rawPageId: string) =>
	ResourceNotFound(h, {
		title: "Status page not found",
		description: ["No status page has the id ", h.code.class("font-mono").children(rawPageId), "."],
		back: { href: statusPagesHref(), label: "Back to status pages" },
	})
