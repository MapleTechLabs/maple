import { type IconName } from "./icon.helpers"
import type { TelemetrySignalKind } from "../data/signal-presence"

// The framework-free part of `./signal-empty-state`: what Effect UI code takes from it.

export const SIGNAL_COPY = {
	traces: {
		noun: "traces",
		icon: "NetworkNodesIcon",
		purpose: "Follow every request through your services, with timing for each step.",
	},
	logs: {
		noun: "logs",
		icon: "FileIcon",
		purpose: "Search every log line and jump to the trace that wrote it.",
	},
	metrics: {
		noun: "metrics",
		icon: "ChartLineIcon",
		purpose: "Chart the counters, gauges and histograms your services and hosts report.",
	},
	sessions: {
		noun: "sessions",
		icon: "EyeIcon",
		purpose: "Watch what a user saw and did, next to the requests their browser made.",
	},
	product_events: {
		noun: "events",
		icon: "ConnectionIcon",
		purpose: "Record what users do in your app, for funnels and web analytics.",
	},
} satisfies Record<TelemetrySignalKind, Readonly<{ noun: string; icon: IconName; purpose: string }>>
