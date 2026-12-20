import type { APIRoute } from "astro"
import { absolute, blocks, docHeader, markdown } from "../lib/page-markdown"
import { useCases } from "../lib/use-cases"
import * as m from "../paraglide/messages.js"

export const GET: APIRoute = ({ site }) =>
	markdown(
		blocks(
			docHeader(m.uc_index_title(), m.uc_index_lede()),
			...useCases.map((entry) =>
				blocks(
					`## ${entry.heroTitle()}`,
					entry.firstCheck(),
					`[${entry.navLabel()}](${absolute(site, `/use-cases/${entry.slug}.md`)})`,
				),
			),
		),
	)
