/** The push flow's rail (Effect UI), as `page/sources/new/view-push-rail`: where the source's data shows up. */
import type { Html } from "effect/ui/html"
import type { PushSourcePlatform } from "@maple/primitives"
import { type DocsPage, docsUrl } from "../../../kit/docs"
import { platformMeta } from "../model/kit/platforms"
import { FlowRail, type RailItem } from "../../../kit/ConnectFlow"

const DOCS_PAGE = {
	opentelemetry: "instrumentation",
	nodejs: "nodejsGuide",
	python: "pythonGuide",
	go: "goGuide",
	java: "javaGuide",
	dotnet: "dotnetGuide",
	ruby: "rubyGuide",
	php: "phpGuide",
	rust: "rustGuide",
	browser: "browserSdk",
	kubernetes: "kubernetes",
	docker: "docker",
	host: "hosts",
	cloudflare_ai_gateway: "cloudflareAiGateway",
	claude_code: "agentSessions",
} satisfies Record<PushSourcePlatform, DocsPage>

/** The first place this platform's data lands. */
const LANDS_IN = {
	browser: { icon: "GlobeIcon", title: "Web analytics", detail: "Sessions, replays and events" },
	claude_code: { icon: "ClaudeIcon", title: "Agent sessions", detail: "Each session with its usage" },
	kubernetes: { icon: "ServerIcon", title: "Infrastructure", detail: "Nodes, pods and containers" },
	docker: { icon: "ServerIcon", title: "Infrastructure", detail: "Containers on each host" },
	host: { icon: "ServerIcon", title: "Infrastructure", detail: "CPU, memory, disk and network" },
} satisfies Partial<Record<PushSourcePlatform, RailItem>>

const landsIn = (platform: PushSourcePlatform): RailItem =>
	platform === "browser" ||
	platform === "claude_code" ||
	platform === "kubernetes" ||
	platform === "docker" ||
	platform === "host"
		? LANDS_IN[platform]
		: { icon: "LayersIcon", title: "Services", detail: "One row per service.name" }

export const ShowsUpRail = <M>(h: Html.H<M>, platform: PushSourcePlatform) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			landsIn(platform),
			{
				icon: "ChartLineIcon",
				title: "Explore",
				detail: "Traces, logs and metrics as soon as they arrive",
			},
			{ icon: "GearIcon", title: "Source page", detail: "Rules, Roll token, Pause" },
		],
		timeNote: "Usually under 1 minute",
		docs: { label: `${platformMeta(platform).label} setup docs`, href: docsUrl(DOCS_PAGE[platform]) },
	})
