import type { APIRoute } from "astro"
import { integrations, type Integration } from "../../lib/integrations"
import { absolute, blocks, docHeader, markdown } from "../../lib/page-markdown"
import { APP_SIGN_UP_URL } from "../../lib/app-urls"

export const getStaticPaths = () =>
	Object.values(integrations).map((integration) => ({
		params: { runtime: integration.slug },
		props: { integration },
	}))

export const GET: APIRoute<{ integration: Integration }> = ({ site, props: { integration } }) => {
	const guide = absolute(site, integration.docsHref)
	return markdown(
		blocks(
			docHeader(integration.heading, integration.lede),
			`[Create a Cloud account](${APP_SIGN_UP_URL}) and choose US or EU. [Check your regional endpoint](${absolute(site, "/docs/reference/regions.md")}) before copying the examples.`,
			...integration.steps.map((step) =>
				blocks(`## ${step.title}`, `\`\`\`${step.language}\n${step.code}\n\`\`\``),
			),
			`## ${integration.gridTitle}`,
			...integration.signals.map((signal) => `- **${signal.title}** ${signal.description}`),
			`[Full ${integration.name} setup guide](${guide})`,
		),
	)
}
