/** The Keys tab's API reference (base URL and scope families) and the pointer to OAuth clients. */
import type { Html } from "effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { TextLink } from "@maple/views/kit/TextLink"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { apiPublicUrl } from "../../../platform/api-base-url"
import { SettingsSection } from "../../../kit/SettingsSection"
import { KeysTabMessage as Msg } from "./model"

type H = Html.H<Msg>

const SCOPE_FAMILY_ROWS = [
	{ id: "api_keys", label: "API keys", description: "Create, roll, and revoke API keys" },
	{ id: "dashboards", label: "Dashboards", description: "Dashboards, templates, and version history" },
	{
		id: "alerts",
		label: "Alerts",
		description: "Alert rules (incl. test/preview/checks), destinations, and incidents",
	},
	{ id: "ingest_keys", label: "Ingest keys", description: "View and roll telemetry ingest keys" },
	{
		id: "attribute_mappings",
		label: "Attribute mappings",
		description: "Ingest-time attribute rewrite rules",
	},
	{
		id: "scrape_targets",
		label: "Scrape targets",
		description: "Prometheus/PlanetScale scrape targets, probes, and checks",
	},
	{ id: "slos", label: "SLOs", description: "Service level objectives and their error budgets" },
	{
		id: "uptime_monitors",
		label: "Uptime monitors",
		description: "Uptime monitors, their checks and test runs",
	},
	{
		id: "probe_reports",
		label: "Probe reports",
		description: "Report target names and bindings for one service and environment",
	},
	{ id: "probes", label: "Probes", description: "Read configuration or manage temporary instrumentation" },
	{ id: "ingest_rules", label: "Ingest rules", description: "Ingest-time drop, sample and redact rules" },
	{
		id: "data_sources",
		label: "Data sources",
		description: "Connected external databases and queries against them",
	},
	{ id: "status_pages", label: "Status pages", description: "Status pages and their configuration" },
	{
		id: "status_page_incidents",
		label: "Status page incidents",
		description: "Incidents and maintenance posted to a status page",
	},
	{ id: "instrumentation", label: "Recommendations", description: "Instrumentation recommendations" },
	{
		id: "investigations",
		label: "Investigations",
		description: "AI investigation war-rooms: list, open, and update status",
	},
	{
		id: "error_issues",
		label: "Errors",
		description: "Error issues and their events; triage actions need write",
	},
	{
		id: "anomalies",
		label: "Anomalies",
		description: "Anomaly incidents (incl. timeseries/resolve/link-issue) and detector settings",
	},
	{
		id: "session_replays",
		label: "Session replays",
		description: "Search sessions, retrieve detail, events, and transcripts",
	},
	{ id: "traces", label: "Traces", description: "Search traces and retrieve spans" },
	{ id: "logs", label: "Logs", description: "Search and retrieve log records" },
	{ id: "metrics", label: "Metrics", description: "Metric catalog and timeseries reads" },
	{ id: "services", label: "Services", description: "Service catalog and health summaries" },
	{ id: "service_map", label: "Service map", description: "Service-to-service topology" },
	{ id: "sources", label: "Sources", description: "Ingest sources and their settings" },
	{
		id: "integrations",
		label: "Integrations",
		description: "Connected integrations, including source code repositories",
	},
	{ id: "query", label: "Query", description: "Structured telemetry queries" },
	{ id: "organization", label: "Organization", description: "Read the organization's identity" },
	{ id: "audit_log", label: "Audit log", description: "Read the audit log (needs Read the audit log)" },
] as const

const ScopeRow = (h: H, family: (typeof SCOPE_FAMILY_ROWS)[number]) =>
	HStack(h, {
		align: "center",
		justify: "between",
		wrap: true,
		className: "gap-x-4 gap-y-1.5 px-4 py-2.5",
	})
		.key(family.id)
		.children(
			Spaced(h, { space: "0.5", fill: true }).children(
				Typography(h, { size: "sm", as: "div" }).children(family.label),
				Typography(h, { size: "xs", tone: "muted", as: "div" }).children(family.description),
			),
			HStack(h, { gap: "1.5", className: "shrink-0" }).children(
				Badge(h, { variant: "outline", mono: true, size: "dense" }).children(family.id, ":read"),
				Badge(h, { variant: "outline", mono: true, size: "dense" }).children(family.id, ":write"),
			),
		)

const Scopes = (h: H, isOpen: boolean) =>
	CollapsibleView(
		h,
		{
			isOpen,
			onToggle: Msg.ToggledScopes(),
			panelId: "keys-scopes-panel",
			triggerClassName:
				"group/scopes hover:bg-surface-sunken active:bg-surface-sunken flex w-full items-center gap-2 px-4 py-3 text-left",
			trigger: [
				Icon(h, "ChevronRightIcon", {
					size: 14,
					className:
						"text-muted-foreground shrink-0 transition-transform group-data-[panel-open]/scopes:rotate-90",
				}),
				Typography(h, { size: "sm", weight: "medium" }).children("Scopes"),
				Typography(h, { size: "sm", tone: "muted" }).children(
					String(SCOPE_FAMILY_ROWS.length),
					" resource families",
				),
				h.span.class("flex-1"),
				h.span
					.class("text-muted-foreground hidden text-2xs md:block")
					.children("Read or write per family. A key without scopes has full access."),
			],
		},
		[
			h.div
				.class("divide-y border-t")
				.children(Arr.map(SCOPE_FAMILY_ROWS, (family) => ScopeRow(h, family))),
		],
	)

export const ApiReference = (h: H, isScopesOpen: boolean) =>
	SettingsSection(
		h,
		{
			id: "keys-reference-heading",
			title: "API reference",
			description: [
				"A REST interface with snake_case JSON, cursor-paginated lists and scoped API keys.",
			],
			framed: false,
			actions: LinkButton(h, { size: "sm", variant: "outline", href: `${apiPublicUrl}/v2/docs` }, [
				Icon(h, "CodeIcon").attr("data-icon", "inline-start"),
				"Open API reference",
			]).attrs({ target: "_blank", rel: "noopener noreferrer" }),
		},
		[
			Panel(h, { className: "divide-y" }).children(
				HStack(h, { align: "center", wrap: true, className: "gap-x-6 gap-y-2 px-4 py-3" }).children(
					h.span
						.class("w-20 shrink-0 font-prose text-xs text-muted-foreground")
						.children("Base URL"),
					h.div.class("min-w-0 flex-1").children(
						CopyableField(h, {
							id: "keys-base-url",
							value: `${apiPublicUrl}/v2`,
							copyLabel: "Base URL",
						}),
					),
				),
				Scopes(h, isScopesOpen),
			),
		],
	)

export const OauthPointer = (h: H) =>
	h.p
		.class("w-full rounded-md border border-dashed p-4 font-prose text-sm text-muted-foreground")
		.children(
			"Clients signed in with OAuth don't use keys. See and revoke them in the ",
			TextLink(h, { href: "/settings/mcp", weight: "normal" }).children(
				"Connected clients section of MCP",
			),
			".",
		)
