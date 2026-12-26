/**
 * The feature-page registry. One entry per `/features/<slug>` route, in all
 * three locales.
 *
 * Read `page-registry.ts` first — messages are stored uncalled, and this file
 * must not import `.astro` or `astro:i18n`. The header's label and description
 * live in `nav-entries.ts`, the only part a browser downloads.
 *
 * Screenshot allocation: no capture anchors more than two pages, homepage
 * included. Where two pages wanted the same shot, the one whose argument needs
 * it keeps it and the other takes a live artifact — `service-catalog` gives up
 * `surface-map` to `microservices-debugging` and gets `LiveServiceMap`;
 * `distributed-tracing` takes `hero-traces` (3600 w) over `flow-02-trace`.
 *
 * The hero shows the product: the live artifact by default, else a `heroShot` or a
 * `heroAside`. Whatever goes there appears nowhere else on the page. Plates and gallery
 * shots carry a `crop`: a capture scaled whole into a column is too small to read.
 *
 * `related` is hand-picked rather than derived. The old RelatedFeatures did
 * `filter().slice(0, 3)` over one array, which sent every page to the same
 * first three slugs and left four features with no inbound links at all. Each
 * slug below appears in at least two others' lists.
 */
import * as m from "../i18n/messages.js"
import { featureNav } from "./nav-entries"
import { APP_MAIN, type Feature } from "./page-registry"
import { Number as Num, Array as Arr } from "effect"

export const features: Feature[] = [
	{
		slug: "distributed-tracing",
		illustration: "distributed-tracing",
		illustrationAlt: "Engraving of a Roman aqueduct carrying water down a hillside through a round basin",
		// The waterfall, not the explorer artifact: its opening flow view is too small beside a headline.
		heroAside: "trace-waterfall",
		...featureNav["distributed-tracing"],
		seoTitle: m.feat_tracing_seo_title,
		seoDescription: m.feat_tracing_seo_desc,
		heroTitle: m.feat_tracing_hero_title,
		heroLede: m.feat_tracing_hero_lede,
		panel: {
			route: "/traces",
			constant: "trace 4f9ac21e…8b7d40f2",
			plate: {
				src: "/screenshots/hero-traces.webp",
				width: 2880,
				height: 1620,
				alt: "A slow database span selected in an 18-span waterfall, with its query attributes open alongside",
				crop: APP_MAIN,
			},
			facts: [
				{ key: "signal", value: "traces" },
				{ key: "transport", value: "OTLP/gRPC · OTLP/HTTP" },
				{ key: "views", value: "waterfall · flamegraph · flow" },
				{ key: "attributes", value: "db.statement · http.status_code · exception.type" },
				{ key: "joins.on", value: "trace_id · span_id" },
				{ key: "sampling", value: "head" },
			],
			title: m.feat_tracing_panel_title,
			lede: m.feat_tracing_panel_lede,
		},
		artifact: {
			id: "trace-visualization",
			title: m.feat_tracing_artifact_title,
			lede: m.feat_tracing_artifact_lede,
			wide: true,
		},
		extraSections: [],
		gallery: [
			{
				id: "gallery-traces-list",
				route: "/traces",
				title: "One row per trace",
				alt: "The trace list with one row per request, its services, span count, duration and status",
				crop: { x: 0.333, y: 0.155, zoom: 1.5 },
			},
			{
				id: "surface-traces-peek",
				route: "/traces",
				title: "Peek without leaving the list",
				alt: "A failed checkout opened in the peek sheet beside the trace list",
				crop: { x: 0.248, y: 0, zoom: 1.33 },
			},
			{
				id: "gallery-trace-waterfall",
				route: "/traces/:id",
				title: "Where the 5 seconds went",
				alt: "A failed checkout's waterfall, with the payment insert waiting five seconds for a pool connection",
				crop: { x: 0.1785, y: 0.17, zoom: 1.35 },
			},
			{
				id: "gallery-trace-flow",
				route: "/traces/:id",
				title: "Services the request touched",
				alt: "The same trace reduced to the services it passed through",
				crop: { x: 0.4, y: 0.43, zoom: 2.4 },
			},
		],
		capTitle: m.feat_tracing_cap_title,
		capabilities: [
			{ op: "/traces", title: m.feat_tracing_cap_1_title, body: m.feat_tracing_cap_1_body },
			{ op: "flamegraph", title: m.feat_tracing_cap_2_title, body: m.feat_tracing_cap_2_body },
			{ op: "flow view", title: m.feat_tracing_cap_3_title, body: m.feat_tracing_cap_3_body },
			{ op: "db.statement", title: m.feat_tracing_cap_4_title, body: m.feat_tracing_cap_4_body },
			{ op: "trace_id", title: m.feat_tracing_cap_5_title, body: m.feat_tracing_cap_5_body },
		],
		plan: {
			meters: ["traces"],
			retention: m.feat_plan_ret_traces,
			limit: null,
			docs: "/docs/explore/traces",
		},
		related: ["service-catalog", "log-management", "error-tracking"],
		relatedUseCases: ["microservices-debugging"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "browser-sessions",
		illustration: "browser-sessions",
		illustrationAlt: "Engraving of a Roman amphitheatre seen through a stone archway",
		...featureNav["browser-sessions"],
		seoTitle: m.feat_sessions_seo_title,
		seoDescription: m.feat_sessions_seo_desc,
		heroTitle: m.feat_sessions_hero_title,
		heroLede: m.feat_sessions_hero_lede,
		panel: {
			route: "/replays",
			constant: "session s_9f31 · 6:12",
			plate: {
				src: "/screenshots/strip-session.webp",
				width: 2880,
				height: 1620,
				alt: "A session replay with the recorded viewport playing beside its console, network and error tabs",
				crop: APP_MAIN,
			},
			facts: [
				{ key: "signal", value: "sessions" },
				{ key: "records", value: "DOM · console · network · errors" },
				{ key: "joins.on", value: "session_id · trace_id" },
				{ key: "masking", value: "input · text · client-side" },
				{ key: "sampling", value: "SDK config · 0–1" },
			],
			title: m.feat_sessions_panel_title,
			lede: m.feat_sessions_panel_lede,
		},
		artifact: {
			id: "browser-sessions",
			title: m.feat_sessions_artifact_title,
			lede: m.feat_sessions_artifact_lede,
			wide: true,
		},
		extraSections: [],
		gallery: [],
		capTitle: m.feat_sessions_cap_title,
		capabilities: [
			{ op: "event stream", title: m.feat_sessions_cap_1_title, body: m.feat_sessions_cap_1_body },
			{ op: "rrweb", title: m.feat_sessions_cap_2_title, body: m.feat_sessions_cap_2_body },
			{ op: "session_id", title: m.feat_sessions_cap_3_title, body: m.feat_sessions_cap_3_body },
			{ op: "http.status_code", title: m.feat_sessions_cap_4_title, body: m.feat_sessions_cap_4_body },
			{ op: "mask rules", title: m.feat_sessions_cap_5_title, body: m.feat_sessions_cap_5_body },
		],
		plan: {
			meters: ["browser_sessions"],
			retention: m.feat_plan_ret_sessions,
			limit: null,
			docs: "/docs/session-replay/browser-sdk",
		},
		related: ["distributed-tracing", "error-tracking", "product-events"],
		relatedUseCases: ["ecommerce-observability"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "product-events",
		// No engraving yet: the prompt is in art/features/product-events-prompt.md.
		...featureNav["product-events"],
		seoTitle: m.feat_pe_seo_title,
		seoDescription: m.feat_pe_seo_desc,
		heroTitle: m.feat_pe_hero_title,
		heroLede: m.feat_pe_hero_lede,
		// No panel: there is no funnel capture in the library yet. The live funnel
		// carries the hero, the paths chart the second view, and the sources section
		// shows how events get in.
		panel: null,
		artifact: {
			id: "funnel",
			title: m.feat_pe_artifact_title,
			lede: m.feat_pe_artifact_lede,
			wide: true,
		},
		extraSections: ["product-events-paths", "product-events-sources"],
		gallery: [],
		capTitle: m.feat_pe_cap_title,
		capabilities: [
			{ op: "$pageview", title: m.feat_pe_cap_1_title, body: m.feat_pe_cap_1_body },
			{ op: "maple.product_event.name", title: m.feat_pe_cap_2_title, body: m.feat_pe_cap_2_body },
			{ op: "identify()", title: m.feat_pe_cap_3_title, body: m.feat_pe_cap_3_body },
			{ op: "drop-off · paths", title: m.feat_pe_cap_4_title, body: m.feat_pe_cap_4_body },
			{ op: "source: product_events", title: m.feat_pe_cap_5_title, body: m.feat_pe_cap_5_body },
			{ op: "query_funnel()", title: m.feat_pe_cap_6_title, body: m.feat_pe_cap_6_body },
		],
		plan: {
			meters: ["product_events"],
			retention: m.feat_plan_ret_events,
			limit: null,
			docs: "/docs/product-events/overview",
		},
		related: ["browser-sessions", "metrics-dashboards", "distributed-tracing"],
		relatedUseCases: ["ecommerce-observability"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "log-management",
		illustration: "log-management",
		illustrationAlt: "Engraving of a Roman archive with shelves of scrolls and a reading table",
		...featureNav["log-management"],
		seoTitle: m.feat_logs_seo_title,
		seoDescription: m.feat_logs_seo_desc,
		heroTitle: m.feat_logs_hero_title,
		heroLede: m.feat_logs_hero_lede,
		panel: {
			route: "/logs",
			constant: "severity >= WARN",
			plate: {
				src: "/screenshots/strip-logs.webp",
				width: 2880,
				height: 1620,
				alt: "Structured log search with severity facets and attribute filters down the left rail",
				crop: APP_MAIN,
			},
			facts: [
				{ key: "signal", value: "logs" },
				{ key: "transport", value: "OTLP · no agent" },
				{ key: "severity", value: "TRACE · DEBUG · INFO · WARN · ERROR · FATAL" },
				{ key: "filters", value: "body · resource.* · log.*" },
				{ key: "joins.on", value: "trace_id · span_id" },
				{ key: "buckets", value: "5 min" },
			],
			title: m.feat_logs_panel_title,
			lede: m.feat_logs_panel_lede,
		},
		artifact: {
			id: "log-stream",
			title: m.feat_logs_artifact_title,
			lede: m.feat_logs_artifact_lede,
		},
		extraSections: [],
		gallery: [
			{
				id: "gallery-logs-errors",
				route: "/logs",
				title: "ERROR across every service",
				alt: "Log search filtered to ERROR, with the volume chart and the lines that explain each failure",
				crop: { x: 0.355, y: 0.08, zoom: 1.551 },
			},
			{
				id: "gallery-logs-service",
				route: "/logs",
				title: "Warnings before the failures",
				alt: "WARN lines: payment-svc reporting 20 of 20 pool connections in use, and slow requests upstream",
				crop: { x: 0.355, y: 0.08, zoom: 1.551 },
			},
		],
		capTitle: m.feat_logs_cap_title,
		capabilities: [
			{ op: "/logs?q=", title: m.feat_logs_cap_1_title, body: m.feat_logs_cap_1_body },
			{ op: "severity", title: m.feat_logs_cap_2_title, body: m.feat_logs_cap_2_body },
			{ op: "trace_id", title: m.feat_logs_cap_3_title, body: m.feat_logs_cap_3_body },
			{ op: "volume histogram", title: m.feat_logs_cap_4_title, body: m.feat_logs_cap_4_body },
			{ op: "OTLP", title: m.feat_logs_cap_5_title, body: m.feat_logs_cap_5_body },
		],
		plan: { meters: ["logs"], retention: m.feat_plan_ret_logs, limit: null, docs: "/docs/explore/logs" },
		related: ["distributed-tracing", "error-tracking", "metrics-dashboards"],
		relatedUseCases: ["ecommerce-observability"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "metrics-dashboards",
		illustration: "metrics-dashboards",
		illustrationAlt: "Engraving of a Roman water clock beside a row of columns",
		// A metric's own chart, where the page's artifact is a log histogram.
		heroShot: {
			id: "gallery-metric-latency",
			route: "/metrics/:name",
			title: "Request duration, six hours",
			alt: "http.server.request.duration charted over six hours, with the jump after the bad deploy",
			crop: { x: 0.1785, y: 0.09, zoom: 1.4, aspect: 1.45 },
		},
		...featureNav["metrics-dashboards"],
		seoTitle: m.feat_metrics_seo_title,
		seoDescription: m.feat_metrics_seo_desc,
		heroTitle: m.feat_metrics_hero_title,
		heroLede: m.feat_metrics_hero_lede,
		panel: {
			route: "/metrics",
			constant: "http.server.request.duration",
			plate: {
				src: "/screenshots/surface-metrics.webp",
				width: 2880,
				height: 1620,
				alt: "The metric explorer listing every metric with its type, service and data point count",
				// Six metric cards fill the top of the screen: a wide window, not an empty lower half.
				crop: { ...APP_MAIN, aspect: 2.1 },
			},
			facts: [
				{ key: "signal", value: "metrics" },
				{ key: "temporality", value: "delta · cumulative" },
				{ key: "widgets", value: "series · stat · table · histogram" },
				{ key: "percentiles", value: "p50 · p95 · p99" },
				{ key: "variables", value: "$service · $env" },
			],
			title: m.feat_metrics_panel_title,
			lede: m.feat_metrics_panel_lede,
		},
		artifact: {
			id: "logs-volume",
			title: m.feat_metrics_artifact_title,
			lede: m.feat_metrics_artifact_lede,
		},
		extraSections: [],
		gallery: [
			{
				id: "gallery-metric-pool",
				route: "/metrics/:name",
				title: "Requests waiting on the pool",
				alt: "db.client.connection.pending_requests for payment-svc: zero until the deploy, then 30 to 40 requests waiting for a connection",
				crop: { x: 0.1785, y: 0.335, zoom: 1.6 },
			},
			{
				id: "gallery-dashboard-templates",
				route: "/dashboards/templates",
				title: "Templates your data supports",
				alt: "Dashboard templates sorted by which ones the incoming telemetry can fill",
				crop: { x: 0.1785, y: 0.115, zoom: 2.05 },
			},
		],
		capTitle: m.feat_metrics_cap_title,
		capabilities: [
			{ op: "time series", title: m.feat_metrics_cap_1_title, body: m.feat_metrics_cap_1_body },
			{ op: "stat + threshold", title: m.feat_metrics_cap_2_title, body: m.feat_metrics_cap_2_body },
			{ op: "$service", title: m.feat_metrics_cap_3_title, body: m.feat_metrics_cap_3_body },
			{ op: "group by", title: m.feat_metrics_cap_4_title, body: m.feat_metrics_cap_4_body },
			{ op: "select range", title: m.feat_metrics_cap_5_title, body: m.feat_metrics_cap_5_body },
		],
		plan: {
			meters: ["metrics"],
			retention: m.feat_plan_ret_metrics,
			limit: null,
			docs: "/docs/explore/metrics",
		},
		related: ["cost-explorer", "log-management", "kubernetes-monitoring"],
		relatedUseCases: ["api-performance"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "service-catalog",
		illustration: "service-catalog",
		illustrationAlt: "Engraving of a Roman city from above, its districts joined by streets",
		...featureNav["service-catalog"],
		seoTitle: m.feat_catalog_seo_title,
		seoDescription: m.feat_catalog_seo_desc,
		heroTitle: m.feat_catalog_hero_title,
		heroLede: m.feat_catalog_hero_lede,
		panel: {
			route: "/services",
			constant: "12 services · env production",
			plate: {
				// The capture's real 16:9 size, so this plate shows the whole page,
				// where the homepage carousel covers it into a 1400×720 stage.
				src: "/screenshots/hero-services.webp",
				width: 2880,
				height: 1620,
				alt: "The service catalog listing latency percentiles, error-rate trends and throughput per service",
				crop: APP_MAIN,
			},
			facts: [
				{ key: "topology", value: "derived from spans" },
				{ key: "nodes", value: "service · db · cache · external" },
				{ key: "edges", value: "parent → child" },
				{ key: "per.service", value: "p50 · p95 · p99 · error% · req/s" },
				{ key: "color", value: "16 hues · service identity" },
			],
			title: m.feat_catalog_panel_title,
			lede: m.feat_catalog_panel_lede,
		},
		artifact: {
			id: "service-map",
			title: m.feat_catalog_artifact_title,
			lede: m.feat_catalog_artifact_lede,
			wide: true,
		},
		extraSections: [],
		gallery: [
			{
				id: "gallery-service-operations",
				route: "/services/:name",
				title: "Operations, slowest first",
				alt: "payment-svc operations: the payments queries and POST /charges at 10 to 12% errors and a 5 second p95",
				crop: { x: 0.1785, y: 0.02, zoom: 1.25, aspect: 2.4 },
			},
			{
				id: "gallery-service-dependencies",
				route: "/services/:name",
				title: "What it calls",
				alt: "payment-svc dependencies: Postgres at 7.8% errors and a 5 second p95, and api.stripe.com",
				crop: { x: 0.1785, y: 0.02, zoom: 1.25, aspect: 2.4 },
			},
			{
				id: "surface-service-map",
				route: "/service-map",
				title: "Built from real calls",
				alt: "The service map grouped by namespace, with databases, caches and the failing edge in red",
				crop: { x: 0.27, y: 0.25, zoom: 1.75 },
			},
			{
				id: "surface-service-detail",
				route: "/services/:name",
				title: "Deploy on the chart",
				alt: "payment-svc latency, Apdex and error rate with the 3.5.0 deploy marked",
				crop: { x: 0.1785, y: 0.16, zoom: 1.218 },
			},
		],
		capTitle: m.feat_catalog_cap_title,
		capabilities: [
			{ op: "edges", title: m.feat_catalog_cap_1_title, body: m.feat_catalog_cap_1_body },
			{ op: "db.system", title: m.feat_catalog_cap_2_title, body: m.feat_catalog_cap_2_body },
			{ op: "1-hop / 2-hop", title: m.feat_catalog_cap_3_title, body: m.feat_catalog_cap_3_body },
			{ op: "service.name", title: m.feat_catalog_cap_4_title, body: m.feat_catalog_cap_4_body },
			{ op: "service.version", title: m.feat_catalog_cap_5_title, body: m.feat_catalog_cap_5_body },
		],
		plan: {
			meters: ["traces"],
			retention: m.feat_plan_ret_services,
			limit: null,
			docs: "/docs/explore/services",
		},
		related: ["alerts", "kubernetes-monitoring", "uptime-monitoring"],
		relatedUseCases: ["microservices-debugging"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "error-tracking",
		illustration: "error-tracking",
		illustrationAlt: "Engraving of a Roman arch with a cracked keystone",
		heroShot: {
			id: "gallery-issue-detail",
			route: "/errors/issues/:id",
			title: "One issue, every occurrence",
			alt: "The ConnectionTimeout issue open with its stack trace, trend and affected traces",
			crop: { x: 0.1785, y: 0.105, zoom: 1.6, aspect: 1.45 },
		},
		...featureNav["error-tracking"],
		seoTitle: m.feat_errors_seo_title,
		seoDescription: m.feat_errors_seo_desc,
		heroTitle: m.feat_errors_hero_title,
		heroLede: m.feat_errors_hero_lede,
		panel: {
			route: "/errors",
			constant: "ConnectionTimeout · payment-svc",
			plate: {
				src: "/screenshots/surface-errors.webp",
				width: 2880,
				height: 1620,
				alt: "Errors grouped by type with counts, affected services and last-seen times",
				// The list ends two thirds down the screen.
				crop: { ...APP_MAIN, aspect: 1.9 },
			},
			facts: [
				{ key: "groups.by", value: "exception.type + message" },
				{ key: "normalizes", value: "ids · hashes · hosts · emails" },
				{ key: "per.issue", value: "first · last · count · services" },
				{ key: "joins.on", value: "trace_id · span_id" },
				{ key: "severity", value: "manual > ai > detector" },
				{ key: "groups", value: "every minute" },
			],
			title: m.feat_errors_panel_title,
			lede: m.feat_errors_panel_lede,
		},
		// Captures are the proof here: an errors list is a static surface, and a
		// live artifact would be animation for its own sake.
		artifact: null,
		extraSections: [],
		gallery: [
			{
				id: "surface-traces-peek",
				route: "/traces",
				title: "The trace behind it",
				alt: "A failing checkout opened from the issue, showing the span that threw",
				crop: { x: 0.248, y: 0, zoom: 1.33 },
			},
		],
		capTitle: m.feat_errors_cap_title,
		capabilities: [
			{ op: "fingerprint", title: m.feat_errors_cap_1_title, body: m.feat_errors_cap_1_body },
			{ op: "exception.stacktrace", title: m.feat_errors_cap_2_title, body: m.feat_errors_cap_2_body },
			{ op: "first seen", title: m.feat_errors_cap_3_title, body: m.feat_errors_cap_3_body },
			{ op: "claim", title: m.feat_errors_cap_4_title, body: m.feat_errors_cap_4_body },
			{ op: "set severity", title: m.feat_errors_cap_5_title, body: m.feat_errors_cap_5_body },
		],
		plan: {
			meters: ["traces"],
			retention: m.feat_plan_ret_errors,
			limit: null,
			docs: "/docs/errors/overview",
		},
		related: ["github", "alerts", "ai-mcp-integration"],
		relatedUseCases: ["ecommerce-observability"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "alerts",
		illustration: "alerts",
		illustrationAlt: "Engraving of a watchtower with a lit beacon on a rocky coast",
		...featureNav.alerts,
		seoTitle: m.feat_alerts_seo_title,
		seoDescription: m.feat_alerts_seo_desc,
		heroTitle: m.feat_alerts_hero_title,
		heroLede: m.feat_alerts_hero_lede,
		panel: {
			route: "/alerts",
			constant: "rule high-error-rate · critical",
			plate: {
				src: "/screenshots/surface-alert-rule.webp",
				width: 2560,
				height: 1320,
				alt: "An error-rate rule's detail page: the evaluator-produced preview chart crossing the 5% threshold, with the rule reported healthy",
				// A 1280 px capture, so the same 256 px sidebar is a fifth of it.
				crop: { x: 0.2, y: 0, zoom: 1.25, aspect: Num.divideUnsafe(1024, 660) },
			},
			facts: [
				{ key: "signals", value: "error_rate · p95 · p99 · apdex · throughput" },
				{ key: "sources", value: "traces · logs · metrics · SQL" },
				{ key: "evaluates", value: "every minute" },
				{ key: "fires.after", value: "N consecutive breaches" },
				{ key: "group.by", value: "service.name · attr.*" },
				{
					key: "routes.to",
					value: "slack · teams · google chat · discord · telegram · pagerduty · incident.io · linear · email · webhook",
				},
			],
			title: m.feat_alerts_panel_title,
			lede: m.feat_alerts_panel_lede,
		},
		artifact: {
			id: "alert-firing",
			title: m.feat_alerts_artifact_title,
			lede: m.feat_alerts_artifact_lede,
			wide: true,
		},
		extraSections: [],
		gallery: [
			{
				id: "gallery-alert-create",
				route: "/alerts/create",
				title: "Preview before you save",
				alt: "A high error rate rule on payment-svc, previewed against the last day of data",
				crop: { x: 0.1785, y: 0.085, zoom: 1.25 },
			},
			{
				id: "surface-service-detail",
				route: "/services/:name",
				title: "What it would have caught",
				alt: "payment-svc error rate climbing after the 3.5.0 deploy",
				crop: { x: 0.583, y: 0.53, zoom: 2.4 },
			},
		],
		capTitle: m.feat_alerts_cap_title,
		capabilities: [
			{ op: "query builder", title: m.feat_alerts_cap_1_title, body: m.feat_alerts_cap_1_body },
			{ op: "preview", title: m.feat_alerts_cap_2_title, body: m.feat_alerts_cap_2_body },
			{ op: "group by", title: m.feat_alerts_cap_3_title, body: m.feat_alerts_cap_3_body },
			{ op: "check log", title: m.feat_alerts_cap_4_title, body: m.feat_alerts_cap_4_body },
			{ op: "renotify 30m", title: m.feat_alerts_cap_5_title, body: m.feat_alerts_cap_5_body },
		],
		plan: {
			meters: [],
			retention: m.feat_plan_ret_alerts,
			limit: null,
			docs: "/docs/alerting/alert-rules",
		},
		related: ["uptime-monitoring", "status-pages", "product-events"],
		relatedUseCases: ["api-performance"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "uptime-monitoring",
		...featureNav["uptime-monitoring"],
		seoTitle: m.feat_uptime_seo_title,
		seoDescription: m.feat_uptime_seo_desc,
		heroTitle: m.feat_uptime_hero_title,
		heroLede: m.feat_uptime_hero_lede,
		// No panel: there is no uptime capture yet. The live monitor list carries the
		// surface, and the check-as-trace section carries the argument.
		panel: null,
		artifact: {
			id: "uptime",
			title: m.feat_uptime_artifact_title,
			lede: m.feat_uptime_artifact_lede,
			wide: true,
		},
		extraSections: ["uptime-check-trace", "uptime-setup"],
		gallery: [],
		capTitle: m.feat_uptime_cap_title,
		capabilities: [
			{ op: "http", title: m.feat_uptime_cap_1_title, body: m.feat_uptime_cap_1_body },
			{ op: "tcp", title: m.feat_uptime_cap_2_title, body: m.feat_uptime_cap_2_body },
			{ op: "dns", title: m.feat_uptime_cap_3_title, body: m.feat_uptime_cap_3_body },
			{ op: "/hb/<token>", title: m.feat_uptime_cap_4_title, body: m.feat_uptime_cap_4_body },
			{ op: "failures_to_down", title: m.feat_uptime_cap_5_title, body: m.feat_uptime_cap_5_body },
			{
				op: "manage_uptime_monitor()",
				title: m.feat_uptime_cap_6_title,
				body: m.feat_uptime_cap_6_body,
			},
		],
		plan: {
			meters: ["uptime_monitors"],
			retention: null,
			limit: m.feat_plan_limit_uptime,
			docs: "/docs/alerting/uptime-monitoring",
		},
		related: ["alerts", "status-pages", "distributed-tracing"],
		relatedUseCases: ["api-performance"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "status-pages",
		illustration: "status-pages",
		illustrationAlt: "Engraving of a Roman forum with a speaker's platform in front of a colonnade",
		...featureNav["status-pages"],
		seoTitle: m.feat_status_seo_title,
		seoDescription: m.feat_status_seo_desc,
		heroTitle: m.feat_status_hero_title,
		heroLede: m.feat_status_hero_lede,
		// No plates: every frame on this page is the real public-page renderer at build time,
		// so it stays sharp at any width. The hero runs the page mid-incident.
		panel: null,
		artifact: {
			id: "status-page",
			title: m.feat_status_artifact_title,
			lede: m.feat_status_artifact_lede,
			wide: true,
		},
		extraSections: ["status-page-timeline", "status-page-themes", "status-page-feeds"],
		gallery: [],
		capTitle: m.feat_status_cap_title,
		capabilities: [
			{ op: "CNAME", title: m.feat_status_cap_1_title, body: m.feat_status_cap_1_body },
			{ op: "group", title: m.feat_status_cap_2_title, body: m.feat_status_cap_2_body },
			{ op: "write / review", title: m.feat_status_cap_3_title, body: m.feat_status_cap_3_body },
			{ op: "maintenance", title: m.feat_status_cap_4_title, body: m.feat_status_cap_4_body },
			{ op: "password · internal", title: m.feat_status_cap_6_title, body: m.feat_status_cap_6_body },
			{ op: "break glass", title: m.feat_status_cap_7_title, body: m.feat_status_cap_7_body },
			{
				op: "manage_status_page()",
				title: m.feat_status_cap_8_title,
				body: m.feat_status_cap_8_body,
			},
		],
		plan: { meters: [], retention: null, limit: null, docs: "/docs/alerting/status-pages" },
		cta: { title: m.feat_status_cta_title, lede: m.feat_status_cta_lede },
		related: ["uptime-monitoring", "alerts", "ai-mcp-integration"],
		relatedUseCases: ["api-performance"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "agent-sessions",
		...featureNav["agent-sessions"],
		seoTitle: m.feat_agent_sessions_seo_title,
		seoDescription: m.feat_agent_sessions_seo_desc,
		heroTitle: m.feat_agent_sessions_hero_title,
		heroLede: m.feat_agent_sessions_hero_lede,
		heroShot: {
			id: "docs/agent-sessions-03-transcript",
			route: "/agent-sessions/:id",
			title: "One conversation, every model and tool call",
			alt: "An Agent Sessions transcript showing user turns, assistant replies, model calls, tool calls, tokens and a linked trace",
			crop: { x: 0.18, y: 0.08, zoom: 1.28, aspect: 1.55 },
		},
		panel: {
			route: "/agent-sessions",
			constant: "session dspy-maple-proof-session",
			plate: {
				src: "/screenshots/docs/agent-sessions-01-list.webp",
				width: 2880,
				height: 1330,
				alt: "The Agent Sessions list in Maple with one row per AI conversation, including services, model, duration, LLM calls, tool calls, tokens, cost and errors",
				crop: { x: 0.16, y: 0.08, zoom: 1.22, aspect: 1.9 },
			},
			facts: [
				{ key: "signal", value: "agent sessions" },
				{ key: "input", value: "OpenTelemetry GenAI spans" },
				{ key: "groups.on", value: "gen_ai.conversation.id" },
				{ key: "calls", value: "model · tool · workflow" },
				{ key: "frameworks", value: "DSPy · LangChain · Pydantic AI · Vercel AI SDK · more" },
				{ key: "joins.on", value: "trace_id · span_id" },
			],
			title: m.feat_agent_sessions_panel_title,
			lede: m.feat_agent_sessions_panel_lede,
		},
		artifact: null,
		extraSections: [],
		gallery: [
			{
				id: "docs/agent-sessions-02-overview",
				route: "/agent-sessions/:id",
				title: "Tokens, latency and errors by turn",
				alt: "An Agent Sessions overview with model and tool call counts, token usage, cost, duration and failures for one AI conversation",
				crop: { x: 0.18, y: 0.06, zoom: 1.2, aspect: 1.75 },
			},
			{
				id: "docs/agent-sessions-04-tools",
				route: "/agent-sessions/:id/tools",
				title: "Tool calls and results",
				alt: "The tools tab for an AI agent session, listing each tool call with status, latency and the trace span behind it",
				crop: { x: 0.18, y: 0.08, zoom: 1.22, aspect: 1.75 },
			},
			{
				id: "docs/agent-sessions-05-trace",
				route: "/traces/:id",
				title: "Open the trace behind the agent",
				alt: "A trace opened from an AI agent session, showing the underlying OpenTelemetry spans for the conversation",
				crop: { x: 0.18, y: 0.06, zoom: 1.2, aspect: 1.9 },
			},
		],
		capTitle: m.feat_agent_sessions_cap_title,
		capabilities: [
			{
				op: "gen_ai.conversation.id",
				title: m.feat_agent_sessions_cap_1_title,
				body: m.feat_agent_sessions_cap_1_body,
			},
			{
				op: "gen_ai.input.messages",
				title: m.feat_agent_sessions_cap_2_title,
				body: m.feat_agent_sessions_cap_2_body,
			},
			{
				op: "gen_ai.usage.*",
				title: m.feat_agent_sessions_cap_3_title,
				body: m.feat_agent_sessions_cap_3_body,
			},
			{
				op: "execute_tool",
				title: m.feat_agent_sessions_cap_4_title,
				body: m.feat_agent_sessions_cap_4_body,
			},
			{
				op: "trace_id",
				title: m.feat_agent_sessions_cap_5_title,
				body: m.feat_agent_sessions_cap_5_body,
			},
			{
				op: "DSPy · LangChain · OTel",
				title: m.feat_agent_sessions_cap_6_title,
				body: m.feat_agent_sessions_cap_6_body,
			},
		],
		plan: {
			meters: ["traces"],
			retention: m.feat_plan_ret_traces,
			limit: null,
			docs: "/docs/agent-sessions/overview",
		},
		related: ["distributed-tracing", "ai-mcp-integration", "log-management"],
		relatedUseCases: ["api-performance"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "ai-mcp-integration",
		illustration: "ai-mcp-integration",
		illustrationAlt: "Engraving of an armillary sphere on a table inside a small Roman temple",
		...featureNav["ai-mcp-integration"],
		seoTitle: m.feat_mcp_seo_title,
		seoDescription: m.feat_mcp_seo_desc,
		heroTitle: m.feat_mcp_hero_title,
		heroLede: m.feat_mcp_hero_lede,
		panel: {
			route: "/mcp",
			constant: "api.maple.dev/mcp",
			plate: {
				src: "/screenshots/surface-mcp.webp",
				width: 2880,
				height: 1620,
				alt: "The MCP server page showing the endpoint and client setup",
				crop: APP_MAIN,
			},
			facts: [
				{ key: "protocol", value: "MCP · Streamable HTTP" },
				{ key: "clients", value: "Claude Code · Cursor · any Streamable HTTP client" },
				{ key: "auth", value: "API key · OAuth with PKCE" },
				{ key: "scope", value: "one org per key" },
				{ key: "tools", value: "130+ · each marked read or write" },
				{
					key: "reads",
					value: "traces · logs · metrics · sessions · issues · agent sessions · infra",
				},
				{
					key: "writes",
					value: "issues · alert rules · on-call · SLOs · uptime monitors · status pages · dashboards · ingest rules",
				},
			],
			title: m.feat_mcp_panel_title,
			lede: m.feat_mcp_panel_lede,
		},
		artifact: {
			id: "mcp-transcript",
			title: m.feat_mcp_artifact_title,
			lede: m.feat_mcp_artifact_lede,
			wide: true,
		},
		extraSections: [],
		gallery: [],
		capTitle: m.feat_mcp_cap_title,
		capabilities: [
			{ op: "diagnose_service()", title: m.feat_mcp_cap_1_title, body: m.feat_mcp_cap_1_body },
			{ op: "find_slow_traces()", title: m.feat_mcp_cap_2_title, body: m.feat_mcp_cap_2_body },
			{ op: "inspect_trace()", title: m.feat_mcp_cap_3_title, body: m.feat_mcp_cap_3_body },
			{ op: "claim_error_issue()", title: m.feat_mcp_cap_4_title, body: m.feat_mcp_cap_4_body },
			{ op: "org scope", title: m.feat_mcp_cap_5_title, body: m.feat_mcp_cap_5_body },
		],
		plan: { meters: [], retention: null, limit: null, docs: "/docs/reference/mcp" },
		related: ["error-tracking", "github", "service-catalog"],
		relatedUseCases: ["api-performance"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "kubernetes-monitoring",
		illustration: "kubernetes-monitoring",
		illustrationAlt: "Engraving of a Roman harbour with rows of warehouses and a lighthouse",
		...featureNav["kubernetes-monitoring"],
		seoTitle: m.page_k8s_title,
		seoDescription: m.page_k8s_desc,
		heroTitle: m.page_k8s_heading,
		heroLede: m.page_k8s_subtitle,
		// No panel: there is no Kubernetes capture in the library, and this page's
		// surface is carried by the console section below — which is the live
		// workloads view, at full fidelity, rather than a placeholder dot-grid.
		panel: null,
		artifact: {
			id: "k8s-heatmap",
			title: m.k8s_title,
			lede: m.k8s_lede,
			wide: true,
		},
		extraSections: ["k8s-console", "k8s-views", "k8s-correlation", "k8s-install"],
		gallery: [],
		capTitle: m.feat_k8s_cap_title,
		capabilities: [
			{ op: "helm install", title: m.page_k8s_helm, body: m.page_k8s_helm_desc },
			{ op: "k8s.pod.name", title: m.page_k8s_correlation, body: m.page_k8s_correlation_desc },
			{ op: "k8s_cluster", title: m.page_k8s_kube_state, body: m.page_k8s_kube_state_desc },
			{ op: "/infra/kubernetes", title: m.page_k8s_views, body: m.page_k8s_views_desc },
			{ op: "OTel Operator", title: m.page_k8s_operator, body: m.page_k8s_operator_desc },
			{ op: "one endpoint", title: m.page_k8s_multi, body: m.page_k8s_multi_desc },
		],
		plan: {
			meters: ["metrics"],
			retention: m.feat_plan_ret_k8s,
			limit: null,
			docs: "/docs/infrastructure/kubernetes",
		},
		related: ["service-catalog", "metrics-dashboards", "cost-explorer"],
		relatedUseCases: ["microservices-debugging"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "cost-explorer",
		// No engraving: the hero carries the bill itself, as one statement.
		heroAside: "cost-statement",
		...featureNav["cost-explorer"],
		seoTitle: m.feat_cost_seo_title,
		seoDescription: m.feat_cost_seo_desc,
		heroTitle: m.feat_cost_hero_title,
		heroLede: m.feat_cost_hero_lede,
		// No panel and no artifact: there is no Cost capture in the library, and the surface is
		// carried by the explorer section, which is the page's own chart and table at full width.
		panel: null,
		artifact: null,
		extraSections: ["cost-explorer", "cost-sources", "cost-budgets"],
		gallery: [],
		capTitle: m.feat_cost_cap_title,
		capabilities: [
			{ op: "group by", title: m.feat_cost_cap_1_title, body: m.feat_cost_cap_1_body },
			{ op: "drill down", title: m.feat_cost_cap_2_title, body: m.feat_cost_cap_2_body },
			{ op: "previous period", title: m.feat_cost_cap_3_title, body: m.feat_cost_cap_3_body },
			{ op: "billing currency", title: m.feat_cost_cap_4_title, body: m.feat_cost_cap_4_body },
		],
		plan: {
			meters: [],
			retention: m.feat_plan_ret_cost,
			limit: m.feat_plan_limit_cost,
			docs: "/docs/cost/overview",
		},
		faq: [
			{ question: m.feat_cost_faq_1_q, answer: m.feat_cost_faq_1_a },
			{ question: m.feat_cost_faq_2_q, answer: m.feat_cost_faq_2_a },
			{ question: m.feat_cost_faq_3_q, answer: m.feat_cost_faq_3_a },
			{ question: m.feat_cost_faq_4_q, answer: m.feat_cost_faq_4_a },
			{ question: m.feat_cost_faq_5_q, answer: m.feat_cost_faq_5_a },
			{ question: m.feat_cost_faq_6_q, answer: m.feat_cost_faq_6_a },
		],
		cta: { title: m.feat_cost_cta_title, lede: m.feat_cost_cta_lede },
		related: ["alerts", "kubernetes-monitoring", "metrics-dashboards"],
		relatedUseCases: ["microservices-debugging"],
		locales: ["en", "ja", "ko"],
	},

	{
		slug: "github",
		// The review sheet: the artifact below is the comment itself, too tall to sit beside a headline.
		heroShot: {
			id: "gallery-code-review-pr",
			route: "/code-review/pull-requests",
			title: "A review, with its outcome and confidence",
			alt: "A pull request's review sheet: outcome, confidence, quality, summary, key changes and before-merge steps",
			// Starts under the sheet's close button, which would sit in the frame's corner.
			crop: { x: 0.528, y: 0.055, zoom: 2.12, aspect: 1.45 },
		},
		...featureNav.github,
		seoTitle: m.feat_github_seo_title,
		seoDescription: m.feat_github_seo_desc,
		heroTitle: m.feat_github_hero_title,
		heroLede: m.feat_github_hero_lede,
		panel: {
			route: "/code-review",
			constant: "acme · 41 PRs reviewed · 30d",
			plate: {
				src: "/screenshots/surface-code-review.webp",
				width: 2880,
				height: 1620,
				alt: "Code Review analytics: pull requests reviewed and issues caught per day, with the repositories that had the most issues",
				crop: APP_MAIN,
			},
			facts: [
				{ key: "writes", value: "summary comment · inline review · check run" },
				{ key: "lenses", value: "correctness · security · performance · observability · tests" },
				{ key: "reads", value: "traces · open errors · alerts · dashboards" },
				{ key: "blocks", value: "telemetry an alert or dashboard reads" },
				{ key: "after", value: "production, an hour after the deploy" },
				{ key: "rules", value: "org defaults · repo overrides" },
			],
			title: m.feat_github_panel_title,
			lede: m.feat_github_panel_lede,
		},
		artifact: {
			id: "pr-review",
			title: m.feat_github_artifact_title,
			lede: m.feat_github_artifact_lede,
		},
		// The CI captures live in their section rather than the gallery: the tab and the
		// run's trace read as one story about a red build.
		extraSections: ["github-ci", "github-after-merge"],
		gallery: [],
		capTitle: m.feat_github_cap_title,
		capabilities: [
			{ op: "github.app", title: m.feat_github_cap_1_title, body: m.feat_github_cap_1_body },
			{ op: "pull_request", title: m.feat_github_cap_2_title, body: m.feat_github_cap_2_body },
			{ op: "before_merge", title: m.feat_github_cap_3_title, body: m.feat_github_cap_3_body },
			{ op: "telemetry.contract", title: m.feat_github_cap_4_title, body: m.feat_github_cap_4_body },
			{ op: "workflow_run", title: m.feat_github_cap_5_title, body: m.feat_github_cap_5_body },
			{ op: "ci_runs()", title: m.feat_github_cap_6_title, body: m.feat_github_cap_6_body },
			{ op: "read_source_file()", title: m.feat_github_cap_7_title, body: m.feat_github_cap_7_body },
			{ op: "review.rules", title: m.feat_github_cap_8_title, body: m.feat_github_cap_8_body },
		],
		plan: {
			meters: ["ai_credits"],
			retention: m.feat_plan_ret_ci,
			limit: null,
			docs: "/docs/code-review/overview",
		},
		related: ["error-tracking", "ai-mcp-integration", "distributed-tracing"],
		relatedUseCases: ["api-performance"],
		locales: ["en", "ja", "ko"],
	},
]

export const featureSlugs = Arr.map(features, (feature) => feature.slug)

export const featureBySlug = (slug: string) => features.find((feature) => feature.slug === slug)
