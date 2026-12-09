import { type DocsPage } from "./docs"
import type { FrameworkId } from "./sdk-snippets"
import type { TelemetrySignalKind } from "@maple/views/data/signal-presence"

// The dashboard's copy for a signal's empty state: where each signal comes from, and the setup page
// and guides it links. Presence comes from the page's Model.

export type SignalSetup = Readonly<{
	source: string
	action: string
	setupDocs: DocsPage
	guideDocs: DocsPage
	setupFramework?: FrameworkId | undefined
	setupTab?: "install" | "instrument" | "agent" | undefined
}>

/** Where each signal comes from, and the setup page and guide its empty state links. */
export const SIGNAL_SETUP = {
	traces: {
		source: "Send spans from an OpenTelemetry SDK in your app.",
		action: "Set up tracing",
		setupDocs: "instrumentation",
		guideDocs: "traces",
	},
	logs: {
		source: "Add an OpenTelemetry log exporter to the logger you already use; stdout alone doesn't reach Maple.",
		action: "Set up logging",
		setupDocs: "instrumentation",
		guideDocs: "logs",
	},
	metrics: {
		source: "Send them from an OpenTelemetry metric reader, a Prometheus scrape, or the Maple agent.",
		action: "Set up metrics",
		setupDocs: "instrumentation",
		guideDocs: "metrics",
	},
	sessions: {
		source: "Add the Maple browser SDK to your site.",
		action: "Set up session replay",
		setupDocs: "browserSdk",
		guideDocs: "sessionReplay",
		setupFramework: "browser",
	},
	product_events: {
		source: "Send them with track() from the Maple browser SDK.",
		action: "Set up product analytics",
		setupDocs: "productEventsApi",
		guideDocs: "webAnalytics",
		setupFramework: "browser",
	},
} satisfies Record<TelemetrySignalKind, SignalSetup>
