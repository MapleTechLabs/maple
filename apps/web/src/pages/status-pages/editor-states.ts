/** The status page editor's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import * as DateTime from "effect/DateTime"
import * as Num from "effect/Number"
import type {
	StatusPageComponentId,
	StatusPageIncidentId,
	StatusPageIncidentKind,
	StatusPageVisibility,
} from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import type {
	V2StatusPage,
	V2StatusPageComponent,
	V2StatusPageCustomDomain,
	V2StatusPageIncident,
} from "@maple/domain/http/v2"
import { DEFAULT_STATUS_PAGE_THEME, type StatusPageThemePreset } from "@maple/domain/status-page"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { NOW } from "../../kit/alert-test-rows"
import { downMonitor, httpMonitor } from "../../kit/uptime/test-monitors"
import type {
	BrandingField,
	ComponentTextField,
	IncidentEditField,
	IncidentTextField,
	SettingsTextField,
	ThemeColorField,
} from "./model/shared/form"
import { component, componentId, incident, incidentId, statusPage, updateId } from "./model/shared/test-pages"
import { ENGINEER, LIST_ORG_KEY, MEMBER } from "./list-states"

export const EDITOR_NOW = NOW
export const EDITOR_ORG_KEY = LIST_ORG_KEY
/** Admins hold every status page grant (break-glass included), the default here; engineers edit and post. */
export const ADMIN = Policy.grantsOf(["org:admin"])
/** Reads the page and its incidents, posts nothing. */
export const ANALYST = Policy.grantsOf(["org:analyst"])
export { ENGINEER, MEMBER }

/** What the user did after the reads landed, in the words of the page, not of either framework. */
export type EditorStep =
	| { readonly _tag: "OpenComponent"; readonly id: StatusPageComponentId }
	| { readonly _tag: "ComponentField"; readonly field: ComponentTextField; readonly value: string }
	| { readonly _tag: "MoveComponent"; readonly id: StatusPageComponentId; readonly offset: number }
	| { readonly _tag: "AskDeleteComponent"; readonly id: StatusPageComponentId }
	| { readonly _tag: "OpenAdd" }
	| { readonly _tag: "OpenIncident"; readonly id: StatusPageIncidentId }
	| { readonly _tag: "NewIncident"; readonly kind: StatusPageIncidentKind }
	| { readonly _tag: "IncidentField"; readonly field: IncidentTextField; readonly value: string }
	| { readonly _tag: "ToggleIncidentComponent"; readonly id: StatusPageComponentId }
	| { readonly _tag: "ReviewIncident" }
	| { readonly _tag: "PostUpdate"; readonly id: StatusPageIncidentId; readonly isResolving: boolean }
	| { readonly _tag: "UpdateField"; readonly field: "status" | "body" | "endedAt"; readonly value: string }
	| { readonly _tag: "ReviewUpdate" }
	| { readonly _tag: "EditIncident"; readonly id: StatusPageIncidentId }
	| { readonly _tag: "IncidentEditField"; readonly field: IncidentEditField; readonly value: string }
	| { readonly _tag: "AskDeleteIncident"; readonly id: StatusPageIncidentId }
	| { readonly _tag: "Setting"; readonly field: SettingsTextField; readonly value: string }
	| { readonly _tag: "SaveSettingsFailed"; readonly failure: LoadFailure }
	| { readonly _tag: "PickVisibility"; readonly visibility: StatusPageVisibility }
	| { readonly _tag: "Password"; readonly value: string }
	| { readonly _tag: "CustomDomain"; readonly value: string }
	| { readonly _tag: "AskRemoveDomain" }
	| { readonly _tag: "BreakGlass"; readonly action: "rotate" | "revoke" }
	| { readonly _tag: "TokenIssued"; readonly token: string; readonly suffix: string }
	| { readonly _tag: "EditJson" }
	| { readonly _tag: "Json"; readonly value: string }
	| { readonly _tag: "AskDeletePage" }
	| { readonly _tag: "EditBranding"; readonly field: BrandingField }
	| { readonly _tag: "PickPreset"; readonly preset: StatusPageThemePreset }
	| { readonly _tag: "ThemeColor"; readonly field: ThemeColorField; readonly value: string }
	| { readonly _tag: "Publish" }
	| { readonly _tag: "PreviewState"; readonly state: "live" | "operational" | "outage" | "maintenance" }
	| { readonly _tag: "PreviewWidth"; readonly width: "desktop" | "mobile" }

export type EditorCase = Readonly<{
	/** `view` and `section` of the address. */
	view?: string
	section?: string
	/** The URL segment, when it is not the fixture page's id. */
	rawPageId?: string
	/** The page read's answer; absent while it loads. */
	page?: { readonly ok: V2StatusPage } | { readonly failed: LoadFailure }
	/** Absent: the three default components; `"pending"`: still loading. */
	components?: ReadonlyArray<V2StatusPageComponent> | "pending" | { readonly failed: LoadFailure }
	incidents?: ReadonlyArray<V2StatusPageIncident>
	monitorsFail?: boolean
	customDomain?: V2StatusPageCustomDomain | { readonly failed: LoadFailure }
	configFail?: boolean
	grants?: ReadonlyArray<Policy.Permission>
	/** The org's address key not derived yet. */
	noOrgKey?: boolean
	steps?: ReadonlyArray<EditorStep>
}>

const FAILURE = toLoadFailure(new Error("down"))
const NOT_FOUND: LoadFailure = { ...toLoadFailure(new Error("missing")), code: "status_page_not_found" }

/** The custom domain read as the API answers it: none set, on a deployment that offers them. */
export const customDomain = (fields: Partial<V2StatusPageCustomDomain> = {}): V2StatusPageCustomDomain => ({
	object: "status_page_custom_domain",
	page_id: statusPage().id,
	available: true,
	cname_target: "status-domains.maple.dev",
	hostname: null,
	status: null,
	dns_records: [],
	last_error: null,
	last_checked_at: null,
	activated_at: null,
	created_at: null,
	...fields,
})

const PENDING_DOMAIN = customDomain({
	hostname: "status.acme.com",
	status: "pending_dns",
	dns_records: [
		{ type: "CNAME", name: "status.acme.com", value: "status-domains.maple.dev", purpose: "routing" },
		{
			type: "TXT",
			name: "_maple-challenge.status.acme.com",
			value: "maple-status-page=1c2ba8fdad86fbbe9cdd85449b0e85c6",
			purpose: "ownership",
		},
	],
	last_error: "custom hostname does not CNAME to this zone.",
	created_at: "2026-10-01T12:00:00.000Z",
})

const ACTIVE_DOMAIN = customDomain({
	hostname: "status.acme.com",
	status: "active",
	activated_at: "2026-10-01T12:00:00.000Z",
	created_at: "2026-10-01T11:00:00.000Z",
})

const iso = (hoursFromNow: number) =>
	DateTime.formatIso(DateTime.makeUnsafe(Num.sum(NOW, Num.multiply(hoursFromNow, 3_600_000))))

/** Grouped components: one on a working monitor, one on a down monitor, one set by hand. */
export const EDITOR_COMPONENTS: ReadonlyArray<V2StatusPageComponent> = [
	component(1, { name: "API", group: "Core", monitor_id: httpMonitor().id }),
	component(2, { name: "Dashboard", group: "Core" }),
	component(3, { name: "Webhooks", group: "Core", monitor_id: downMonitor().id }),
	component(4, { name: "CDN", group: "Edge", manual_status: "degraded" }),
	component(5, { name: "Docs" }),
]

/** An open incident, a draft, a resolved one; maintenance in progress, scheduled and completed. */
export const EDITOR_INCIDENTS: ReadonlyArray<V2StatusPageIncident> = [
	incident(1, { title: "Elevated API errors" }),
	incident(2, {
		title: "Slow webhooks",
		published: false,
		impact: "minor",
		component_ids: [componentId(3)],
	}),
	incident(3, {
		title: "Delayed ingest",
		status: "resolved",
		resolved_at: iso(-2),
		started_at: iso(-4),
		updates: [
			{
				id: updateId(3),
				status: "resolved",
				body: "Ingest is **caught up**.",
				source: "dashboard",
				created_at: iso(-2),
			},
		],
	}),
	incident(4, {
		kind: "maintenance",
		title: "Database upgrade",
		status: "in_progress",
		impact: "none",
		scheduled_start: iso(-1),
		scheduled_end: iso(1),
		auto_complete: true,
	}),
	incident(5, {
		kind: "maintenance",
		title: "Edge migration",
		status: "scheduled",
		impact: "none",
		scheduled_start: iso(24),
		scheduled_end: iso(26),
		auto_complete: false,
		component_ids: [componentId(4)],
	}),
	incident(6, {
		kind: "maintenance",
		title: "Certificate rotation",
		status: "completed",
		impact: "none",
		scheduled_start: iso(-30),
		scheduled_end: iso(-29),
		resolved_at: iso(-29),
		updates: [
			{
				id: updateId(6),
				status: "completed",
				body: "Done.",
				source: "auto",
				created_at: iso(-29),
			},
		],
	}),
]

const PAGE = { ok: statusPage() } as const
const DRAFT = { ok: statusPage({ draft: true, published_at: null }) } as const
const INTERNAL = { ok: statusPage({ name: "Ops board", slug: "acme-ops", visibility: "internal" }) } as const
const PASSWORD = { ok: statusPage({ visibility: "password", has_password: true }) } as const
const WITH_TOKEN = { ok: statusPage({ break_glass_token_suffix: "a1b2" }) } as const
const BRANDED = {
	ok: statusPage({
		logo_url: "https://acme.example/logo.svg",
		logo_dark_url: "https://acme.example/logo-dark.svg",
		favicon_url: "https://acme.example/favicon.png",
		website_url: "https://acme.example",
	}),
} as const
const DARK = {
	ok: statusPage({
		theme: {
			...DEFAULT_STATUS_PAGE_THEME,
			preset: "midnight",
			appearance: "dark",
			accent: "#a78bfa",
			card: "#1e1b2e",
		},
	}),
} as const

const S = (view: string, section?: string) => (section === undefined ? { view } : { view, section })
const BASIC = S("settings", "basic")
const MONITORS = S("settings", "monitors")
const APPEARANCE = S("settings", "appearance")
const ADVANCED = S("settings", "advanced")
const C1 = componentId(1)
const C2 = componentId(2)

export const EDITOR_STATES: ReadonlyArray<readonly [string, EditorCase]> = [
	// The page itself
	["bad-id", { rawPageId: "not-a-page", page: PAGE }],
	["loading", {}],
	["not-found", { page: { failed: NOT_FOUND } }],
	["failed", { page: { failed: FAILURE } }],
	// Live page
	["page", { page: PAGE }],
	["page-draft-member", { page: DRAFT, grants: MEMBER }],
	["page-draft", { page: DRAFT }],
	["page-draft-publishing", { page: DRAFT, steps: [{ _tag: "Publish" }] }],
	["page-internal", { page: INTERNAL }],
	["page-reads-loading", { page: PAGE, components: "pending" }],
	["page-reads-failed", { page: PAGE, components: { failed: FAILURE } }],
	["page-no-org-key", { page: PAGE, noOrgKey: true }],
	[
		"page-preview-outage",
		{
			page: PAGE,
			steps: [
				{ _tag: "PreviewState", state: "outage" },
				{ _tag: "PreviewWidth", width: "mobile" },
			],
		},
	],
	["page-empty", { page: PAGE, components: [] }],
	// Just published
	["live", { ...S("live"), page: PAGE }],
	["live-draft", { ...S("live"), page: DRAFT }],
	["live-internal", { ...S("live"), page: INTERNAL }],
	["live-member", { ...S("live"), page: PAGE, grants: MEMBER }],
	[
		"live-token",
		{
			...S("live"),
			page: PAGE,
			steps: [{ _tag: "TokenIssued", token: "sp_bg_secret1234", suffix: "1234" }],
		},
	],
	// Incidents
	["incidents-empty", { ...S("incidents"), page: PAGE, incidents: [] }],
	["incidents", { ...S("incidents"), page: PAGE }],
	["incidents-analyst", { ...S("incidents"), page: PAGE, grants: ANALYST }],
	["incidents-empty-analyst", { ...S("incidents"), page: PAGE, incidents: [], grants: ANALYST }],
	[
		"incident-sheet",
		{ ...S("incidents"), page: PAGE, steps: [{ _tag: "OpenIncident", id: incidentId(1) }] },
	],
	[
		"incident-sheet-draft",
		{ ...S("incidents"), page: PAGE, steps: [{ _tag: "OpenIncident", id: incidentId(2) }] },
	],
	[
		"incident-sheet-resolved",
		{ ...S("incidents"), page: PAGE, steps: [{ _tag: "OpenIncident", id: incidentId(3) }] },
	],
	[
		"incident-sheet-analyst",
		{
			...S("incidents"),
			page: PAGE,
			grants: ANALYST,
			steps: [{ _tag: "OpenIncident", id: incidentId(1) }],
		},
	],
	[
		"incident-compose",
		{ ...S("incidents"), page: PAGE, steps: [{ _tag: "NewIncident", kind: "incident" }] },
	],
	[
		"incident-compose-review",
		{
			...S("incidents"),
			page: PAGE,
			steps: [
				{ _tag: "NewIncident", kind: "incident" },
				{ _tag: "IncidentField", field: "title", value: "Checkout errors" },
				{ _tag: "IncidentField", field: "body", value: "We are looking into **failed** checkouts." },
				{ _tag: "ToggleIncidentComponent", id: C1 },
				{ _tag: "ReviewIncident" },
			],
		},
	],
	[
		"incident-update",
		{
			...S("incidents"),
			page: PAGE,
			steps: [
				{ _tag: "OpenIncident", id: incidentId(1) },
				{ _tag: "PostUpdate", id: incidentId(1), isResolving: false },
			],
		},
	],
	[
		"incident-resolve-review",
		{
			...S("incidents"),
			page: PAGE,
			steps: [
				{ _tag: "OpenIncident", id: incidentId(1) },
				{ _tag: "PostUpdate", id: incidentId(1), isResolving: true },
				{ _tag: "UpdateField", field: "body", value: "Errors are back to normal." },
				{ _tag: "ReviewUpdate" },
			],
		},
	],
	[
		"incident-edit",
		{
			...S("incidents"),
			page: PAGE,
			steps: [
				{ _tag: "OpenIncident", id: incidentId(1) },
				{ _tag: "EditIncident", id: incidentId(1) },
				{ _tag: "IncidentEditField", field: "title", value: "" },
			],
		},
	],
	[
		"incident-delete",
		{
			...S("incidents"),
			page: PAGE,
			steps: [
				{ _tag: "OpenIncident", id: incidentId(1) },
				{ _tag: "AskDeleteIncident", id: incidentId(1) },
			],
		},
	],
	// Maintenance
	["maintenance-empty", { ...S("maintenance"), page: PAGE, incidents: [] }],
	["maintenance", { ...S("maintenance"), page: PAGE }],
	[
		"maintenance-compose",
		{ ...S("maintenance"), page: PAGE, steps: [{ _tag: "NewIncident", kind: "maintenance" }] },
	],
	[
		"maintenance-sheet",
		{ ...S("maintenance"), page: PAGE, steps: [{ _tag: "OpenIncident", id: incidentId(4) }] },
	],
	// Settings > Basic settings
	["basic", { ...BASIC, page: PAGE }],
	["basic-member", { ...BASIC, page: PAGE, grants: MEMBER }],
	[
		"basic-edited",
		{ ...BASIC, page: PAGE, steps: [{ _tag: "Setting", field: "name", value: "Acme Cloud" }] },
	],
	[
		"basic-bad-slug",
		{ ...BASIC, page: PAGE, steps: [{ _tag: "Setting", field: "slug", value: "Bad Slug!" }] },
	],
	[
		"basic-save-failed",
		{
			...BASIC,
			page: PAGE,
			steps: [
				{ _tag: "Setting", field: "name", value: "Acme Cloud" },
				{ _tag: "SaveSettingsFailed", failure: FAILURE },
			],
		},
	],
	[
		"basic-auto-incidents",
		{
			...BASIC,
			page: PAGE,
			steps: [
				{ _tag: "Setting", field: "autoIncidentDelay", value: "5" },
				{ _tag: "Setting", field: "autoIncidentTitle", value: "{component} is unavailable" },
			],
		},
	],
	["basic-password", { ...BASIC, page: PASSWORD }],
	[
		"basic-set-password",
		{
			...BASIC,
			page: PAGE,
			steps: [
				{ _tag: "PickVisibility", visibility: "password" },
				{ _tag: "Password", value: "hunter22hunter" },
			],
		},
	],
	[
		"basic-both-edited",
		{
			...BASIC,
			page: PAGE,
			steps: [
				{ _tag: "Setting", field: "name", value: "Acme Cloud" },
				{ _tag: "PickVisibility", visibility: "internal" },
			],
		},
	],
	["basic-internal", { ...BASIC, page: INTERNAL }],
	["basic-draft", { ...BASIC, page: DRAFT }],
	["basic-domain-pending", { ...BASIC, page: PAGE, customDomain: PENDING_DOMAIN }],
	["basic-domain-active", { ...BASIC, page: PAGE, customDomain: ACTIVE_DOMAIN }],
	["basic-domain-unavailable", { ...BASIC, page: PAGE, customDomain: customDomain({ available: false }) }],
	["basic-domain-failed", { ...BASIC, page: PAGE, customDomain: { failed: FAILURE } }],
	[
		"basic-domain-typed",
		{ ...BASIC, page: PAGE, steps: [{ _tag: "CustomDomain", value: "not a domain" }] },
	],
	[
		"basic-domain-remove",
		{ ...BASIC, page: PAGE, customDomain: PENDING_DOMAIN, steps: [{ _tag: "AskRemoveDomain" }] },
	],
	// Settings > Monitors
	["monitors", { ...MONITORS, page: PAGE, components: EDITOR_COMPONENTS }],
	["monitors-member", { ...MONITORS, page: PAGE, components: EDITOR_COMPONENTS, grants: MEMBER }],
	["monitors-empty", { ...MONITORS, page: PAGE, components: [] }],
	["monitors-reads-failed", { ...MONITORS, page: PAGE, monitorsFail: true }],
	[
		"monitors-open",
		{
			...MONITORS,
			page: PAGE,
			components: EDITOR_COMPONENTS,
			steps: [{ _tag: "OpenComponent", id: C1 }],
		},
	],
	[
		"monitors-open-member",
		{
			...MONITORS,
			page: PAGE,
			components: EDITOR_COMPONENTS,
			grants: MEMBER,
			steps: [{ _tag: "OpenComponent", id: C1 }],
		},
	],
	[
		"monitors-edited",
		{
			...MONITORS,
			page: PAGE,
			components: EDITOR_COMPONENTS,
			steps: [
				{ _tag: "OpenComponent", id: C1 },
				{ _tag: "ComponentField", field: "name", value: "Public API" },
			],
		},
	],
	[
		"monitors-name-missing",
		{
			...MONITORS,
			page: PAGE,
			components: EDITOR_COMPONENTS,
			steps: [
				{ _tag: "OpenComponent", id: C1 },
				{ _tag: "ComponentField", field: "name", value: "" },
			],
		},
	],
	[
		"monitors-moved",
		{
			...MONITORS,
			page: PAGE,
			components: EDITOR_COMPONENTS,
			steps: [{ _tag: "MoveComponent", id: C2, offset: -1 }],
		},
	],
	[
		"monitors-discard",
		{
			...MONITORS,
			page: PAGE,
			components: EDITOR_COMPONENTS,
			steps: [
				{ _tag: "OpenComponent", id: C1 },
				{ _tag: "ComponentField", field: "name", value: "Public API" },
				{ _tag: "OpenComponent", id: C2 },
			],
		},
	],
	[
		"monitors-delete",
		{
			...MONITORS,
			page: PAGE,
			components: EDITOR_COMPONENTS,
			steps: [
				{ _tag: "OpenComponent", id: C1 },
				{ _tag: "AskDeleteComponent", id: C1 },
			],
		},
	],
	["monitors-add", { ...MONITORS, page: PAGE, components: [], steps: [{ _tag: "OpenAdd" }] }],
	// Settings > Appearance
	["appearance", { ...APPEARANCE, page: BRANDED }],
	["appearance-empty", { ...APPEARANCE, page: PAGE }],
	["appearance-dark", { ...APPEARANCE, page: DARK }],
	["appearance-member", { ...APPEARANCE, page: BRANDED, grants: MEMBER }],
	[
		"appearance-edited",
		{
			...APPEARANCE,
			page: DARK,
			steps: [
				{ _tag: "PickPreset", preset: "default" },
				{ _tag: "ThemeColor", field: "text", value: "#1e1b2f" },
				{ _tag: "Setting", field: "supportUrl", value: "http://acme" },
			],
		},
	],
	[
		"appearance-branding",
		{ ...APPEARANCE, page: PAGE, steps: [{ _tag: "EditBranding", field: "logoUrl" }] },
	],
	// Settings > Advanced
	["advanced", { ...ADVANCED, page: PAGE }],
	["advanced-member", { ...ADVANCED, page: PAGE, grants: MEMBER }],
	["advanced-engineer", { ...ADVANCED, page: WITH_TOKEN, grants: ENGINEER }],
	["advanced-internal", { ...ADVANCED, page: INTERNAL }],
	["advanced-token", { ...ADVANCED, page: WITH_TOKEN }],
	[
		"advanced-token-issued",
		{
			...ADVANCED,
			page: PAGE,
			steps: [{ _tag: "TokenIssued", token: "sp_bg_secret1234", suffix: "1234" }],
		},
	],
	["advanced-config-failed", { ...ADVANCED, page: PAGE, configFail: true }],
	["advanced-editing", { ...ADVANCED, page: PAGE, steps: [{ _tag: "EditJson" }] }],
	[
		"advanced-json-blocked",
		{
			...ADVANCED,
			page: PAGE,
			steps: [{ _tag: "Setting", field: "name", value: "Acme Cloud" }, { _tag: "EditJson" }],
		},
	],
	[
		"advanced-json-invalid",
		{ ...ADVANCED, page: PAGE, steps: [{ _tag: "EditJson" }, { _tag: "Json", value: "{ not json" }] },
	],
	[
		"advanced-break-glass",
		{ ...ADVANCED, page: WITH_TOKEN, steps: [{ _tag: "BreakGlass", action: "revoke" }] },
	],
	["advanced-delete-page", { ...ADVANCED, page: PAGE, steps: [{ _tag: "AskDeletePage" }] }],
]
