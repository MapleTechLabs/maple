/**
 * What the site header shows of each feature and use case. `NavBar.ts` runs in the browser on every
 * page and reads only this file: the registries carry every page's copy in three languages.
 */
import * as m from "../i18n/messages.js"

type NavEntry = Readonly<{ navLabel: () => string; navDesc: () => string }>

/** Keyed by slug, in the order the header lists them; `nav-entries.test.ts` holds it to the registry. */
export const featureNav = {
	"distributed-tracing": { navLabel: m.nav_distributed_tracing, navDesc: m.nav_desc_distributed_tracing },
	"browser-sessions": { navLabel: m.nav_browser_sessions, navDesc: m.nav_desc_browser_sessions },
	"product-events": { navLabel: m.nav_product_events, navDesc: m.nav_desc_product_events },
	"log-management": { navLabel: m.nav_log_management, navDesc: m.nav_desc_log_management },
	"metrics-dashboards": { navLabel: m.nav_metrics_dashboards, navDesc: m.nav_desc_metrics_dashboards },
	"service-catalog": { navLabel: m.nav_service_catalog, navDesc: m.nav_desc_service_catalog },
	"error-tracking": { navLabel: m.nav_error_tracking, navDesc: m.nav_desc_error_tracking },
	alerts: { navLabel: m.nav_alerts, navDesc: m.nav_desc_alerts },
	"uptime-monitoring": { navLabel: m.nav_uptime, navDesc: m.nav_desc_uptime },
	"status-pages": { navLabel: m.nav_status_pages, navDesc: m.nav_desc_status_pages },
	anomalies: { navLabel: m.nav_anomalies, navDesc: m.nav_desc_anomalies },
	"agent-sessions": { navLabel: m.nav_agent_sessions, navDesc: m.nav_desc_agent_sessions },
	"ai-mcp-integration": { navLabel: m.nav_ai_mcp, navDesc: m.nav_desc_ai_mcp },
	"kubernetes-monitoring": { navLabel: m.nav_kubernetes, navDesc: m.nav_desc_kubernetes },
	"cost-explorer": { navLabel: m.nav_cost_explorer, navDesc: m.nav_desc_cost_explorer },
	github: { navLabel: m.nav_github, navDesc: m.nav_desc_github },
} as const satisfies Readonly<Record<string, NavEntry>>

export const useCaseNav = {
	"api-performance": { navLabel: m.nav_api_performance, navDesc: m.nav_desc_api_performance },
	"ecommerce-observability": { navLabel: m.nav_ecommerce, navDesc: m.nav_desc_ecommerce },
	"microservices-debugging": { navLabel: m.nav_microservices, navDesc: m.nav_desc_microservices },
} as const satisfies Readonly<Record<string, NavEntry>>
