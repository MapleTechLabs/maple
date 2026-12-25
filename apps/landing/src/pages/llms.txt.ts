/**
 * `/llms.txt`: the index that makes the `.md` twins discoverable.
 *
 * `public/robots.txt` already opts every AI crawler in by name; this tells them
 * where the machine-readable copy of the site lives. One section per content
 * family, each stating the `.md` convention in prose and giving one worked
 * example URL, so a model can generalize the pattern from a single fetch.
 *
 * Only URLs that actually resolve go in here. A dead link in the index is worse
 * than an absent section.
 */
import type { APIContext } from "astro"
import { competitors } from "../lib/competitors"
import { features } from "../lib/features"
import { useCases } from "../lib/use-cases"
import { allGuides } from "../lib/guides"
import { alternativesPages, alternativesPath } from "../lib/alternatives"
import { glossaryTerms } from "../lib/glossary"
import { absolute, plainText } from "../lib/page-markdown"
import { scaleProofMarkdown } from "../lib/scale-proof"
import { enterpriseOfferMarkdown } from "../lib/enterprise-offer"
import { API_ORIGIN, API_PATHS, GITHUB_URL, SITE_PATHS } from "../lib/agent-resources"
import * as m from "../i18n/messages.js"
import { Array as Arr } from "effect"

const CONVENTION = (family: string) =>
	`Append \`.md\` to any ${family} URL, or send \`Accept: text/markdown\`, to receive the raw markdown source.`

export const GET = ({ site }: Pick<APIContext, "site">) => {
	const url = (path: string) => absolute(site, path)
	const both = (label: string, path: string) => [
		`- [${label} (Markdown)](${url(`${path}.md`)})`,
		`- [${label} (HTML)](${url(`${path}/`)})`,
	]

	const body = Arr.join(
		[
			"# Maple",
			"",
			"> Maple is a source-available observability platform for traces, logs, and metrics, built on OpenTelemetry. Send OTLP from any instrumented app; there are no proprietary agents.",
			"",
			scaleProofMarkdown(site),
			"",
			"For AI agents and automation, use the resources below.",
			"",

			"## Set up Maple with a coding agent",
			"",
			`To add Maple to a project, follow ${url("/SKILL.md")}. It installs OpenTelemetry across every service in the repo, sends traces, logs and metrics to Maple, and verifies that a real request arrives.`,
			"",
			`An agent reaches Maple through the \`maple\` CLI ([reference](${url("/docs/reference/cli.md")})) or the hosted MCP server at \`${API_ORIGIN}${API_PATHS.mcp}\` ([guide](${url(`${SITE_PATHS.mcpDocs}.md`)})).`,
			"",

			"## Move to Maple from another tool",
			"",
			`A coding agent moves an organization from Sentry, Datadog, PostHog, SigNoz or any other tool by following ${url("/migrate.md")}, with the code from the prompt in Maple. It sends new data to both tools, imports the history and recreates dashboards and alerts. The format for tools without a ready adapter is ${url("/migrate/spec.md")} ([JSON Schema](${url("/migrate/spec.json")})).`,
			"",

			"## Documentation",
			"",
			CONVENTION("docs"),
			"",
			...both("Docs index", "/docs"),
			`- [Full documentation, single file](${url("/llms-full.txt")})`,
			`- Example: [${url("/docs/getting-started/introduction.md")}](${url("/docs/getting-started/introduction.md")})`,
			"",

			"## Pricing",
			"",
			"One plan: $39 a month with 100 GB each of logs, traces and metrics included, then $0.15 per GB per signal and $0.15 per GB-month stored, with retention set per signal; 5,000 browser sessions included, then $0.002 per session; 1M product events included, then $5 per million (page views not counted).",
			"",
			enterpriseOfferMarkdown(site),
			"",
			...both("Pricing", "/pricing"),
			...both("Superwall customer story", "/customers/superwall"),
			...both("Next.js instrumentation", "/integrations/nextjs"),
			`- [Single-service migration checklist and deployment comparison](${url("/migrate/")})`,
			"",

			"## Data regions",
			"",
			"Maple Cloud runs in the United States and the European Union (Frankfurt). An organization picks its region at creation; its telemetry is stored and processed there. Same price in both.",
			"",
			...both("EU hosting", "/eu"),
			"",

			"## Security and compliance",
			"",
			`${m.compliance_audit_log()} ${m.compliance_dpa_held()}. ${m.compliance_audits()}`,
			"",
			...both("Security and compliance", "/security"),
			"",

			"## Changelog",
			"",
			`Maple product updates, one entry per shipped change. The index enumerates every entry. ${CONVENTION("changelog")}`,
			"",
			...both("Changelog index", "/changelog"),
			`- [RSS feed](${url("/changelog/rss.xml")})`,
			"",

			"## Roadmap",
			"",
			"What has shipped, what is being built, and what is being explored.",
			"",
			...both("Roadmap", "/roadmap"),
			"",

			"## Features",
			"",
			`One page per capability, ${features.length} in all. Each states what it costs, how long it keeps data, and links its setup doc. ${CONVENTION("feature")}`,
			"",
			...Arr.map(
				features,
				(feature) => `- [${feature.navLabel()}](${url(`/features/${feature.slug}.md`)})`,
			),
			"",

			"## Use cases",
			"",
			...both("Production debugging by symptom", "/use-cases"),
			"",
			`Worked debugging stories, step by step. ${CONVENTION("use-case")}`,
			"",
			...Arr.map(
				useCases,
				(useCase) => `- [${useCase.navLabel()}](${url(`/use-cases/${useCase.slug}.md`)})`,
			),
			"",

			"## Comparisons",
			"",
			// Named from the registry, so a new comparison page never leaves this line stale.
			`Maple against ${Arr.join(
				Arr.map(competitors, (competitor) => competitor.name),
				", ",
			)}. Each page tabulates the differences with who has the edge on each row, prices one reference month on both at list price, and cites the vendor pages it was checked against, with dates. ${CONVENTION("comparison")}`,
			"",
			...both("Comparisons index", "/compare"),
			...Arr.map(
				competitors,
				(competitor) => `- [${competitor.navLabel()}](${url(`/compare/${competitor.slug}.md`)})`,
			),
			"",

			"## Alternatives roundups",
			"",
			...both("Find alternatives across vendors", "/alternatives"),
			"",
			`Hand-written "<vendor> alternatives" pages: why teams leave that vendor, the tools that answer those reasons with their prices and licenses, when to stay, and dated sources. Maple is listed first and labelled as ours. ${CONVENTION("alternatives")}`,
			"",
			...Arr.map(
				alternativesPages,
				(page) =>
					`- [${page.vendor} alternatives](${url(`${alternativesPath(page.slug)}.md`)}): ${page.blurb}`,
			),
			"",

			"## Guides",
			"",
			"Evergreen explanations of application performance monitoring, observability, OpenTelemetry, and the tools used to operate production software.",
			"",
			`- [Guides index](${url("/guides/")})`,
			// The roundups are listed above with their markdown twins.
			...Arr.map(
				Arr.filter(allGuides, (guide) => !guide.href.startsWith("/alternatives/")),
				(guide) => `- [${guide.title}](${url(`${guide.href}/`)})`,
			),
			"",

			"## Glossary",
			"",
			"One-paragraph definitions of observability and OpenTelemetry terms, each with an example.",
			"",
			`- [Glossary index](${url("/glossary/")})`,
			...Arr.map(
				glossaryTerms,
				(term) => `- [${term.term}](${url(`/glossary/${term.slug}/`)}): ${term.definition}`,
			),
			"",

			"## Maple API",
			"",
			`REST API for the Maple observability platform, base URL \`${API_ORIGIN}/v2\`. Bearer auth with a Maple API key (\`maple_ak_…\`); JSON in and out; every error is a \`{ "error": { "_tag", "type", "code", "message" } }\` envelope; 600 requests/minute per key with \`Retry-After\` on 429.`,
			"",
			`- [Maple API guide](${url(`${SITE_PATHS.apiDocs}.md`)}): authentication, conventions, errors, rate limits`,
			`- [OpenAPI 3.1 specification (JSON)](${url(SITE_PATHS.openapi)}): every operation has an operationId, description, typed parameters and response schemas`,
			`- [Interactive API reference](${API_ORIGIN}${API_PATHS.reference})`,
			`- [Same spec served by the API](${API_ORIGIN}${API_PATHS.openapi})`,
			"",

			"## MCP server",
			"",
			`Maple exposes its API to AI agents as a hosted Model Context Protocol server over Streamable HTTP at \`${API_ORIGIN}${API_PATHS.mcp}\`. Authenticate with a Maple API key as a Bearer token, or let the client complete the OAuth flow advertised at \`${API_ORIGIN}${API_PATHS.oauthResource}\`.`,
			"",
			`- [MCP server guide](${url(`${SITE_PATHS.mcpDocs}.md`)}): connecting Claude, Cursor, and other clients; available tools`,
			`- [MCP server manifest (server.json)](${url(SITE_PATHS.mcpManifest)}), also at ${url(SITE_PATHS.mcpServerJson)} and ${API_ORIGIN}${API_PATHS.mcpManifest}`,
			`- [AI & MCP feature page](${url("/features/ai-mcp-integration.md")})`,
			"",

			"## Command line tool",
			"",
			"The official `maple` binary is a standalone observability stack for local development: one process on localhost that receives OpenTelemetry and serves a full dashboard and query CLI. No account, no Docker, and no hosted service required. It replaces the collector + Jaeger + Prometheus + Loki + Grafana compose stack. The same CLI can optionally talk to a hosted workspace.",
			"",
			`- [Maple Local (Markdown)](${url("/local.md")})`,
			`- [Maple Local (HTML)](${url("/local/")})`,
			`- Homebrew: \`brew install Makisuo/tap/maple\``,
			`- Install script: \`curl -fsSL ${url("/cli/install")} | sh\` ([source](${url("/cli/install")}))`,
			`- [Releases on GitHub](${GITHUB_URL}/releases)`,
			`- [CLI reference](${url("/docs/reference/cli.md")})`,
			"",

			"## Alerting and uptime",
			"",
			"Alert rules on traces, logs and metrics; hosted HTTP, TCP and DNS checks; heartbeats for cron jobs; and public status pages. Each can be set up in the app, over MCP, through the REST API, or in Terraform.",
			"",
			`- [Alert rules](${url("/docs/alerting/alert-rules.md")})`,
			`- [Uptime monitoring overview](${url("/docs/alerting/uptime-monitoring.md")})`,
			`- [Uptime checks](${url("/docs/alerting/uptime-checks.md")})`,
			`- [Heartbeat monitors](${url("/docs/alerting/heartbeat-monitors.md")})`,
			`- [Status pages](${url("/docs/alerting/status-pages.md")})`,
			`- [Terraform resources](${url("/docs/iac/terraform-resources.md")})`,
			"",

			"## SDKs and instrumentation",
			"",
			"Maple ingests OpenTelemetry, so any OTel SDK works unmodified. The Effect SDK and the per-language guides are documented here.",
			"",
			`- [Instrumentation overview](${url("/docs/instrumentation.md")})`,
			`- [Effect SDK](${url("/docs/sdks/effect.md")})`,
			`- [Repository](${GITHUB_URL})`,
			"",

			"## Brand",
			"",
			"Logo, wordmark, colors, and type, with a downloadable kit. Use the artwork as it is rather than redrawing it.",
			"",
			...both("Brand assets", "/brand"),
			`- [Brand kit archive](${url("/brand/maple-brand-kit.zip")})`,
			"",

			"## Company",
			"",
			"Maple is built and operated by Makisuo, Inc.",
			"",
			...both("About Maple", SITE_PATHS.about),
			...both("Contact", SITE_PATHS.contact),
			`- [Privacy policy](${url("/privacy/")})`,
			`- [Terms of service](${url("/terms/")})`,
			"",

			"## Community",
			"",
			"- [Discord](https://discord.gg/BnXjKuwJqP)",
			"- [X](https://x.com/Mapledotdev)",
		],
		"\n",
	)

	return plainText(body)
}
