/** The Keys tab's API reference (base URL and scope families) and the pointer to OAuth clients. */
import type { Html } from "effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { TextLink } from "@maple/views/kit/TextLink"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import * as Policy from "@maple/domain/policy"
import { Array as Arr } from "effect"
import { apiPublicUrl } from "../../../platform/api-base-url"
import { SettingsSection } from "../../../kit/SettingsSection"
import { SCOPE_FAMILIES } from "./create-key"
import { KeysTabMessage as Msg } from "./model"

type H = Html.H<Msg>

/** What each family of `Policy.apiKeyScopeFamilies` covers. */
const SCOPE_DESCRIPTION = {
	api_keys: "Create, roll, and revoke API keys",
	dashboards: "Dashboards, templates, and version history",
	alerts: "Alert rules (incl. test/preview/checks), destinations, and incidents",
	ingest_keys: "View and roll telemetry ingest keys",
	attribute_mappings: "Ingest-time attribute rewrite rules",
	scrape_targets: "Prometheus/PlanetScale scrape targets, probes, and checks",
	slos: "Service level objectives and their error budgets",
	uptime_monitors: "Uptime monitors, their checks and test runs",
	probe_reports: "Report target names and bindings for one service and environment",
	probes: "Read configuration or manage temporary instrumentation",
	ingest_rules: "Ingest-time drop, sample and redact rules",
	data_sources: "Connected external databases and queries against them",
	status_pages: "Status pages and their configuration",
	status_page_incidents: "Incidents and maintenance posted to a status page",
	instrumentation: "Instrumentation recommendations",
	investigations: "AI investigation war-rooms: list, open, and update status",
	error_issues: "Error issues and their events; triage actions need write",
	anomalies: "Anomaly incidents (incl. timeseries/resolve/link-issue) and detector settings",
	session_replays: "Search sessions, retrieve detail, events, and transcripts",
	source_maps: "Upload JavaScript source maps and list the builds that have them",
	deployments: "Record deployments and read the ones recorded",
	traces: "Search traces and retrieve spans",
	logs: "Search and retrieve log records",
	metrics: "Metric catalog and timeseries reads",
	services: "Service catalog and health summaries",
	service_map: "Service-to-service topology",
	sources: "Ingest sources and their settings",
	integrations: "Connected integrations, including source code repositories",
	migrations: "The move from another tool: its state, reports and imported history",
	query: "Structured telemetry queries",
	organization: "Read the organization's identity",
	retention: "How long each kind of telemetry is kept",
	audit_log: "Read the audit log (needs Read the audit log)",
} as const satisfies Record<Policy.ApiKeyScopeFamily["id"], string>

/** The scopes a key can name for a family: a family with nothing to write offers read alone. */
const scopesOf = (family: Policy.ApiKeyScopeFamily): ReadonlyArray<string> => [
	...("writeOnly" in family ? [] : [`${family.id}:read`]),
	...(family.id === "probe_reports"
		? [Policy.probeReportScope("SERVICE", "ENVIRONMENT")]
		: "write" in family
			? [`${family.id}:write`]
			: []),
]

const ScopeRow = (h: H, family: Policy.ApiKeyScopeFamily) =>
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
				Typography(h, { size: "xs", tone: "muted", as: "div" }).children(
					SCOPE_DESCRIPTION[family.id],
				),
			),
			HStack(h, { gap: "1.5", wrap: true, className: "shrink-0 max-sm:w-full" }).children(
				Arr.map(scopesOf(family), (scope) =>
					Badge(h, { variant: "outline", mono: true, size: "dense" }).key(scope).children(scope),
				),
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
				"hover:bg-surface-sunken active:bg-surface-sunken flex w-full items-center gap-2 px-4 py-3 text-left",
			trigger: [
				DisclosureChevron(h, { isOpen, size: 14, className: "text-muted-foreground" }),
				Typography(h, { size: "sm", weight: "medium" }).children("Scopes"),
				Typography(h, { size: "sm", tone: "muted" }).children(
					String(SCOPE_FAMILIES.length),
					" resource families",
				),
				h.span.class("flex-1"),
				h.span
					.class("text-muted-foreground hidden text-2xs md:block")
					.children("Read or write per family. A key without scopes has full access."),
			],
		},
		[h.div.class("divide-y border-t").children(Arr.map(SCOPE_FAMILIES, (family) => ScopeRow(h, family)))],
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
