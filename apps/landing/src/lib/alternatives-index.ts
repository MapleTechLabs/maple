import { alternativesPages, alternativesPath } from "./alternatives"

export const alternativesTitle = "Observability tool alternatives"
export const alternativesDescription =
	"Find tools that appear in several shortlists. For example, if you use Datadog for traces and Sentry for errors, see which tools both guides cover."

// Invert the roundups by stable ID. A tool can have a different name or
// recommendation in each guide, so keep each guide's own reason and anchor.
const mentions = alternativesPages.flatMap((page) =>
	page.alternatives.map((tool) => ({
		tool,
		slug: page.slug,
		vendor: page.vendor,
		href: `${alternativesPath(page.slug)}/#${tool.id}`,
	})),
)

export const candidates = Object.values(Object.groupBy(mentions, ({ tool }) => tool.id))
	.flatMap((matches) => {
		const tool = matches?.[0]?.tool
		return tool && matches ? [{ name: tool.name, ours: tool.ours, matches }] : []
	})
	.sort((a, b) => a.name.localeCompare(b.name, "en"))
