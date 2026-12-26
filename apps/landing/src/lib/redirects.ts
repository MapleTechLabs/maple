/**
 * Moved pages. Astro writes each as a meta-refresh stub for the dev server; in production the
 * Worker answers them with a real 301 (`handler.ts`), which is what search engines follow.
 */
export const REDIRECTS = new Map<string, string>([
	// The monthly release became individual entries.
	["/changelog/2026-07", "/changelog"],
	["/changelog/2026-07.md", "/changelog.md"],
	["/docs/sdks/overview", "/docs/instrumentation"],
	["/docs/sdks/overview.md", "/docs/instrumentation.md"],
	["/docs/session-replay/product-events-api", "/docs/product-events/api"],
	["/docs/session-replay/product-events-api.md", "/docs/product-events/api.md"],
	["/docs/api", "/docs/reference/api"],
	["/docs/api.md", "/docs/reference/api.md"],
	["/docs/mcp", "/docs/reference/mcp"],
	["/docs/mcp.md", "/docs/reference/mcp.md"],
	["/docs/local-mode/cli-reference", "/docs/reference/cli"],
	["/docs/local-mode/cli-reference.md", "/docs/reference/cli.md"],
	["/docs/guides/docker-infrastructure", "/docs/infrastructure/docker"],
	["/docs/guides/docker-infrastructure.md", "/docs/infrastructure/docker.md"],
	["/docs/guides/kubernetes-infrastructure", "/docs/infrastructure/kubernetes"],
	["/docs/guides/kubernetes-infrastructure.md", "/docs/infrastructure/kubernetes.md"],
	["/docs/agent-sessions/setup", "/docs/agent-sessions/overview"],
	["/docs/agent-sessions/setup.md", "/docs/agent-sessions/overview.md"],
	// Anomaly detection was removed.
	["/features/anomalies", "/features/alerts"],
	["/features/anomalies.md", "/features/alerts.md"],
	["/ja/features/anomalies", "/ja/features/alerts"],
	["/ko/features/anomalies", "/ko/features/alerts"],
	["/docs/alerting/anomalies", "/docs/alerting/alert-rules"],
	["/docs/alerting/anomalies.md", "/docs/alerting/alert-rules.md"],
	// Common visitor URLs from production 404 logs.
	["/login", "https://app.maple.dev/sign-in"],
	["/contact-us", "/contact"],
	["/contact-us.md", "/contact.md"],
	["/about-us", "/about"],
	["/about-us.md", "/about.md"],
])
