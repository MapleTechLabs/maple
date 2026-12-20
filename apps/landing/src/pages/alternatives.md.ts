import type { APIRoute } from "astro"
import { alternativesDescription, alternativesTitle, candidates } from "../lib/alternatives-index"
import { absolute, blocks, docHeader, markdown, table } from "../lib/page-markdown"

export const GET: APIRoute = ({ site }) =>
	markdown(
		blocks(
			docHeader(alternativesTitle, alternativesDescription),
			"We build Maple. Tools are listed alphabetically. Each link opens the trade-offs for that switch.",
			table(
				["Tool", "Alternative to"],
				candidates.map(({ name, ours, matches }) => [
					ours ? `${name} (ours)` : name,
					matches.map(({ vendor, href }) => `[${vendor}](${absolute(site, href)})`).join(", "),
				]),
			),
			`[Test a single service](${absolute(site, "/migrate/")}) · [Compare Maple with other platforms](${absolute(site, "/compare.md")})`,
		),
	)
