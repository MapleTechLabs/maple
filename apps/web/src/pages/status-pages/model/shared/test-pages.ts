import {
	StatusPageComponentId,
	StatusPageId,
	StatusPageIncidentId,
	StatusPageIncidentUpdateId,
} from "@maple/domain"
import { DEFAULT_STATUS_PAGE_THEME } from "@maple/domain/status-page"
import {
	type StatusPageConfig,
	statusPageConfigVersion,
	type V2StatusPage,
	type V2StatusPageComponent,
	type V2StatusPageIncident,
} from "@maple/domain/http/v2"
import { DateTime, Number as Num, Schema, Array as Arr } from "effect"
import { NOW } from "../../../../kit/alert-test-rows"

// Status pages as the v2 API decodes them, for the scene tests.

const iso = (msBefore: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, msBefore)))

const MINUTE = 60_000

export const pageId = (n: number) =>
	Schema.decodeSync(StatusPageId)(`0199a010-0000-7000-8000-00000000000${n}`)

export const componentId = (n: number) =>
	Schema.decodeSync(StatusPageComponentId)(`0199a011-0000-7000-8000-00000000000${n}`)

export const incidentId = (n: number) =>
	Schema.decodeSync(StatusPageIncidentId)(`0199a012-0000-7000-8000-00000000000${n}`)

export const updateId = (n: number) =>
	Schema.decodeSync(StatusPageIncidentUpdateId)(`0199a013-0000-7000-8000-00000000000${n}`)

export const statusPage = (fields: Partial<V2StatusPage> = {}): V2StatusPage => ({
	id: pageId(1),
	object: "status_page",
	name: "Acme Status",
	slug: "acme-status",
	description: null,
	website_url: null,
	logo_url: null,
	logo_dark_url: null,
	favicon_url: null,
	support_url: null,
	privacy_url: null,
	terms_url: null,
	theme: DEFAULT_STATUS_PAGE_THEME,
	show_powered_by: true,
	auto_incidents: "draft",
	auto_incident_template: { title: null, message: null, impact: "major", delay_minutes: 0 },
	visibility: "public",
	has_password: false,
	draft: false,
	break_glass_token_suffix: null,
	revision: 3,
	published_revision: 3,
	published_at: iso(Num.multiply(5, MINUTE)),
	last_publish_error: null,
	created_at: iso(Num.multiply(60, MINUTE)),
	updated_at: iso(Num.multiply(5, MINUTE)),
	...fields,
})

export const component = (n: number, fields: Partial<V2StatusPageComponent> = {}): V2StatusPageComponent => ({
	id: componentId(n),
	object: "status_page_component",
	page_id: pageId(1),
	name: `Component ${n}`,
	description: null,
	group: null,
	position: Num.decrement(n),
	monitor_id: null,
	manual_status: null,
	show_uptime: true,
	created_at: iso(Num.multiply(60, MINUTE)),
	updated_at: iso(Num.multiply(60, MINUTE)),
	...fields,
})

export const incident = (n: number, fields: Partial<V2StatusPageIncident> = {}): V2StatusPageIncident => ({
	id: incidentId(n),
	object: "status_page_incident",
	page_id: pageId(1),
	kind: "incident",
	title: `Incident ${n}`,
	impact: "major",
	status: "investigating",
	published: true,
	scheduled_start: null,
	scheduled_end: null,
	auto_complete: true,
	started_at: iso(Num.multiply(10, MINUTE)),
	resolved_at: null,
	component_ids: [componentId(1)],
	updates: [
		{
			id: updateId(n),
			status: "investigating",
			body: "We are looking into elevated error rates.",
			source: "dashboard",
			created_at: iso(Num.multiply(10, MINUTE)),
		},
	],
	created_at: iso(Num.multiply(10, MINUTE)),
	updated_at: iso(Num.multiply(10, MINUTE)),
	...fields,
})

/** The document `GET …/config` returns for a page and its components. */
export const statusPageConfig = (
	page: V2StatusPage,
	components: ReadonlyArray<V2StatusPageComponent>,
): StatusPageConfig => {
	const content: StatusPageConfig = {
		name: page.name,
		slug: page.slug,
		description: page.description,
		website_url: page.website_url,
		logo_url: page.logo_url,
		logo_dark_url: page.logo_dark_url,
		favicon_url: page.favicon_url,
		support_url: page.support_url,
		privacy_url: page.privacy_url,
		terms_url: page.terms_url,
		show_powered_by: page.show_powered_by,
		auto_incidents: page.auto_incidents,
		auto_incident_template: page.auto_incident_template,
		theme: page.theme,
		components: Arr.map(components, (row) => ({
			id: row.id,
			name: row.name,
			description: row.description,
			group: row.group,
			monitor_id: row.monitor_id,
			manual_status: row.manual_status,
			show_uptime: row.show_uptime,
		})),
	}
	return { version: statusPageConfigVersion(content), ...content }
}
