import { CostLinkMatch } from "@maple/domain/cost"
import { CostServiceLink } from "@maple/domain/http"
import { Schema } from "effect"

/** What the link dialog links: the row's field and value, its name on the page, and the link it has. */
export const LinkTarget = Schema.Struct({
	match: CostLinkMatch,
	value: Schema.String,
	label: Schema.String,
	link: Schema.NullOr(CostServiceLink),
})
export type LinkTarget = typeof LinkTarget.Type
