import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Number as Num, Option, Schema, Struct, Array as Arr, Record as Rec, String as Str } from "effect"
import {
	StatusPageAutoIncidents,
	StatusPageComponentId,
	StatusPageComponentStatus,
	StatusPageCustomDomainStatus,
	StatusPageId,
	StatusPageIncidentId,
	StatusPageIncidentImpact,
	StatusPageIncidentKind,
	StatusPageIncidentStatus,
	StatusPageIncidentUpdateId,
	StatusPageUpdateSource,
	StatusPageVisibility,
} from "@maple/primitives"
import {
	DEFAULT_AUTO_INCIDENT_MESSAGE,
	DEFAULT_AUTO_INCIDENT_TITLE,
	DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE,
	DEFAULT_STATUS_PAGE_THEME,
	StatusPageAutoIncidentTemplate,
	StatusPageCustomDomainHostname,
	StatusPageCustomDomainRecordPurpose,
	StatusPageThemeAppearance,
	StatusPageThemeFont,
	StatusPageThemePreset,
	StatusPagePublicSnapshot,
	StatusPageThemeRadius,
	STATUS_PAGE_UPDATE_MAX_LENGTH,
} from "../../status-page"
import { STATUS_PAGE_PASSWORD_MAX_LENGTH, STATUS_PAGE_PASSWORD_MIN_LENGTH } from "../../status-page-access"
import {
	StatusPageComponentNotFoundError,
	StatusPageConflictError,
	StatusPageCustomDomainNotFoundError,
	StatusPageCustomDomainsUnavailableError,
	StatusPageCustomDomainTakenError,
	StatusPageIncidentNotFoundError,
	StatusPageNotFoundError,
	StatusPagePersistenceError,
	StatusPageSlugTakenError,
	StatusPageValidationError,
} from "../status-pages"
import { AuthorizationV2 } from "./auth"
import { ListOf, ListQuery, Timestamp, wireExample } from "./envelopes"
import { V2InsufficientPermissions, V2ParameterInvalid } from "./errors"
import { publicErrors } from "./public-error"
import { PublicId, PublicIdPrefixes } from "./public-id"
import { UptimeMonitorPublicId } from "./uptime-monitors"
import { EndpointAccess, handlerChecks, requires } from "../endpoint-access"

/** `stp_…` public ID ⇄ internal `StatusPageId` (raw UUID). */
export const StatusPagePublicId = PublicId(PublicIdPrefixes.statusPage, StatusPageId)
/** `stc_…` public ID ⇄ internal `StatusPageComponentId`. */
export const StatusPageComponentPublicId = PublicId(
	PublicIdPrefixes.statusPageComponent,
	StatusPageComponentId,
)
/** `sti_…` public ID ⇄ internal `StatusPageIncidentId`. */
export const StatusPageIncidentPublicId = PublicId(PublicIdPrefixes.statusPageIncident, StatusPageIncidentId)
/** `stu_…` public ID ⇄ internal `StatusPageIncidentUpdateId`. */
export const StatusPageIncidentUpdatePublicId = PublicId(
	PublicIdPrefixes.statusPageIncidentUpdate,
	StatusPageIncidentUpdateId,
)

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

const slugField = Schema.String.annotate({
	description:
		"The page's address, `/s/<org key>/<slug>` on the status domain: 3 to 48 lowercase letters, digits or inner hyphens. Unique within the organization.",
	examples: ["acme-status"],
})

const autoIncidentsField = StatusPageAutoIncidents.annotate({
	description:
		"Whether a linked monitor going down opens a page incident: `off`, `draft` (unpublished until you publish it), or `publish`.",
	examples: ["draft"],
})

const autoIncidentTemplateFields = {
	title: StatusPageAutoIncidentTemplate.fields.title.annotate({
		description: `The incident's title, or \`null\` for \`${DEFAULT_AUTO_INCIDENT_TITLE}\`. \`{component}\` becomes the component's name.`,
		examples: ["{component} is unavailable"],
	}),
	message: StatusPageAutoIncidentTemplate.fields.message.annotate({
		description: `Its first update, or \`null\` for \`${DEFAULT_AUTO_INCIDENT_MESSAGE}\`. \`{component}\` becomes the component's name.`,
		examples: ["We are looking into a problem with {component}."],
	}),
	impact: StatusPageAutoIncidentTemplate.fields.impact.annotate({
		description: "Its impact: `none`, `minor`, `major` (the default) or `critical`.",
		examples: ["major"],
	}),
	delay_minutes: StatusPageAutoIncidentTemplate.fields.delay_minutes.annotate({
		description:
			"Minutes the monitor must stay down before the incident opens, 0 (the default) to 60. A shorter outage opens none.",
		examples: [5],
	}),
}

const autoIncidentTemplateExample = {
	title: "{component} is unavailable",
	message: null,
	impact: "major",
	delay_minutes: 5,
} as const

export const V2StatusPageAutoIncidentTemplate = Schema.Struct(autoIncidentTemplateFields).annotate({
	identifier: "StatusPageAutoIncidentTemplate",
	title: "Status page automatic incident template",
	description: "What the incidents `auto_incidents` opens say, and how long a monitor is down first.",
	examples: [wireExample(autoIncidentTemplateExample)],
})

export const V2StatusPageAutoIncidentTemplateParams = Schema.Struct({
	title: Schema.optionalKey(autoIncidentTemplateFields.title),
	message: Schema.optionalKey(autoIncidentTemplateFields.message),
	impact: Schema.optionalKey(autoIncidentTemplateFields.impact),
	delay_minutes: Schema.optionalKey(autoIncidentTemplateFields.delay_minutes),
}).annotate({
	identifier: "StatusPageAutoIncidentTemplateParams",
	title: "Status page automatic incident template parameters",
	description:
		"Template fields to set. Omitted fields keep their current value on update, and take the default on create and in a config. A config without the template keeps the page's.",
	examples: [wireExample({ delay_minutes: 5 })],
})

const visibilityField = StatusPageVisibility.annotate({
	description:
		"Who can read the page: `public` (anyone), `password` (visitors who enter the page password, set with `PUT /v2/status_pages/{id}/password`; no feeds or badge without it) or `internal` (only members of your organization, in Maple; the page is not served at its address or custom domain). Omitted from an update or a config, the page keeps its visibility.",
	examples: ["public"],
})

const themeExample = {
	preset: "midnight",
	appearance: "dark",
	accent: "#a5b4fc",
	background: null,
	text: null,
	card: null,
	border: null,
	radius: "md",
	font: "sans",
} as const

const themeColor = (what: string) =>
	Schema.NullOr(Schema.String).annotate({
		description: `${what} as \`#rrggbb\`, or \`null\` for the preset's. Applies only when \`appearance\` is \`light\` or \`dark\`.`,
		examples: ["#0f1115"],
	})

const themeFields = {
	preset: StatusPageThemePreset.annotate({
		description: "Base palette for light and dark: `default`, `maple`, `mono`, `midnight` or `paper`.",
		examples: ["midnight"],
	}),
	appearance: StatusPageThemeAppearance.annotate({
		description:
			"`auto` follows the visitor's light or dark setting; `light` or `dark` forces one and enables the colour overrides.",
		examples: ["auto"],
	}),
	accent: Schema.NullOr(Schema.String).annotate({
		description:
			"Link and highlight colour as `#rrggbb` in every appearance, or `null` for the preset's.",
		examples: ["#1a2b3c"],
	}),
	background: themeColor("Page background"),
	text: themeColor("Text colour"),
	card: themeColor("Card and group header background"),
	border: themeColor("Border colour"),
	radius: StatusPageThemeRadius.annotate({
		description: "Corner radius of cards, banners and bars: `none`, `sm`, `md` or `lg`.",
		examples: ["md"],
	}),
	font: StatusPageThemeFont.annotate({
		description: "Font family: `sans`, `serif` or `mono` (system fonts).",
		examples: ["sans"],
	}),
}

export const V2StatusPageTheme = Schema.Struct(themeFields).annotate({
	identifier: "StatusPageTheme",
	title: "Status page theme",
	description:
		"How the public page looks. Text must reach a WCAG AA contrast of 4.5:1 on the background and on cards.",
	examples: [wireExample(themeExample)],
})
export type V2StatusPageTheme = typeof V2StatusPageTheme.Type

/** Omitted theme fields keep their current value (the default on create). */
export const V2StatusPageThemeParams = Schema.Struct({
	preset: Schema.optionalKey(themeFields.preset),
	appearance: Schema.optionalKey(themeFields.appearance),
	accent: Schema.optionalKey(themeFields.accent),
	background: Schema.optionalKey(themeFields.background),
	text: Schema.optionalKey(themeFields.text),
	card: Schema.optionalKey(themeFields.card),
	border: Schema.optionalKey(themeFields.border),
	radius: Schema.optionalKey(themeFields.radius),
	font: Schema.optionalKey(themeFields.font),
}).annotate({
	identifier: "StatusPageThemeParams",
	title: "Status page theme parameters",
	description: "Theme fields to set. Omitted fields keep their current value, or the default on create.",
	examples: [wireExample({ preset: "paper", font: "serif" })],
})
export type V2StatusPageThemeParams = typeof V2StatusPageThemeParams.Type

const statusPageExample = {
	id: "stp_YofPTrK9782DWwcnXhpcCw",
	object: "status_page",
	name: "Acme Status",
	slug: "acme-status",
	description: "Live status of Acme's API and dashboard.",
	website_url: "https://acme.example",
	logo_url: null,
	logo_dark_url: null,
	favicon_url: null,
	support_url: "https://acme.example/support",
	privacy_url: "https://acme.example/privacy",
	terms_url: null,
	theme: themeExample,
	show_powered_by: true,
	auto_incidents: "draft",
	auto_incident_template: autoIncidentTemplateExample,
	break_glass_token_suffix: null,
	visibility: "public",
	has_password: false,
	draft: false,
	revision: 4,
	published_revision: 4,
	published_at: "2026-07-15T09:12:00.000Z",
	last_publish_error: null,
	created_at: "2026-07-01T12:00:00.000Z",
	updated_at: "2026-07-15T09:12:00.000Z",
} as const

export const V2StatusPage = Schema.Struct({
	id: StatusPagePublicId,
	object: Schema.Literal("status_page").annotate({
		description: 'The object type, always `"status_page"`.',
		examples: ["status_page"],
	}),
	name: Schema.String.annotate({ description: "Shown as the page title.", examples: ["Acme Status"] }),
	slug: slugField,
	description: Schema.NullOr(Schema.String).annotate({ description: "Text under the title, or `null`." }),
	website_url: Schema.NullOr(Schema.String).annotate({ description: "Your site, linked from the page." }),
	logo_url: Schema.NullOr(Schema.String).annotate({
		description:
			"An https logo URL or an uploaded image as a base64 `data:image/...` URL (at most 128 KB), or `null`.",
	}),
	logo_dark_url: Schema.NullOr(Schema.String).annotate({
		description: "A logo shown in dark mode instead of `logo_url`, as `logo_url` takes it, or `null`.",
	}),
	favicon_url: Schema.NullOr(Schema.String).annotate({
		description: "The page's browser tab icon, as `logo_url` takes it, or `null`.",
	}),
	support_url: Schema.NullOr(Schema.String).annotate({
		description: "An https link to your support or contact page, shown in the page header, or `null`.",
	}),
	privacy_url: Schema.NullOr(Schema.String).annotate({
		description: "An https link to your privacy policy, shown in the page footer, or `null`.",
	}),
	terms_url: Schema.NullOr(Schema.String).annotate({
		description: "An https link to your terms of service, shown in the page footer, or `null`.",
	}),
	theme: V2StatusPageTheme,
	show_powered_by: Schema.Boolean.annotate({ description: "Whether the page credits Maple." }),
	auto_incidents: autoIncidentsField,
	auto_incident_template: V2StatusPageAutoIncidentTemplate,
	break_glass_token_suffix: Schema.NullOr(Schema.String).annotate({
		description: "Last 6 characters of the break-glass token, or `null` when none is issued.",
	}),
	visibility: visibilityField,
	has_password: Schema.Boolean.annotate({
		description: "Whether a page password is set. The password itself is never returned.",
	}),
	draft: Schema.Boolean.annotate({
		description:
			"True while the page is a draft: it is not public until `POST /v2/status_pages/{id}/publish`.",
	}),
	revision: Schema.Number.annotate({ description: "Bumped by every change a visitor could see." }),
	published_revision: Schema.Number.annotate({
		description: "The revision now served. Behind `revision` until the next publish.",
	}),
	published_at: Schema.NullOr(Timestamp).annotate({
		description: "When the page was last published, or `null` before the first publish.",
	}),
	last_publish_error: Schema.NullOr(Schema.String).annotate({
		description: "Why the last publish failed, or `null` when it succeeded.",
	}),
	created_at: Timestamp,
	updated_at: Timestamp,
}).annotate({
	identifier: "StatusPage",
	title: "Status Page",
	description:
		"A public status page. Maple publishes it to edge storage, so it stays up when Maple does not.",
	examples: [wireExample(statusPageExample)],
})
export type V2StatusPage = typeof V2StatusPage.Type

export const V2StatusPageUpdateParams = Schema.Struct({
	name: Schema.optionalKey(NonEmptyString),
	slug: Schema.optionalKey(slugField),
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	website_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	logo_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	logo_dark_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	favicon_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	support_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	privacy_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	terms_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	theme: Schema.optionalKey(V2StatusPageThemeParams),
	show_powered_by: Schema.optionalKey(Schema.Boolean),
	auto_incidents: Schema.optionalKey(autoIncidentsField),
	auto_incident_template: Schema.optionalKey(V2StatusPageAutoIncidentTemplateParams),
	visibility: Schema.optionalKey(visibilityField),
}).annotate({
	identifier: "StatusPageUpdateParams",
	title: "Status page update parameters",
	description: "Request body for updating a status page. Omitted fields are left unchanged.",
	examples: [wireExample({ theme: { accent: "#1a2b3c" } })],
})
export type V2StatusPageUpdateParams = typeof V2StatusPageUpdateParams.Type

export const V2StatusPageDeleteResponse = Schema.Struct({
	id: StatusPagePublicId,
	object: Schema.Literal("status_page"),
	deleted: Schema.Literal(true),
}).annotate({
	identifier: "StatusPageDeleteResponse",
	title: "Status page delete response",
	description: "Confirmation that a status page was deleted.",
	examples: [wireExample({ id: "stp_YofPTrK9782DWwcnXhpcCw", object: "status_page", deleted: true })],
})

export const V2StatusPagePublishResult = Schema.Struct({
	id: StatusPagePublicId,
	object: Schema.Literal("status_page.publish_result"),
	outcome: Schema.Literals(["published", "unchanged", "queued"]).annotate({
		description:
			"`published` wrote a new snapshot, `unchanged` found nothing visible to change, `queued` leaves it to the next minutely publish.",
	}),
	revision: Schema.Number.annotate({ description: "The page revision this publish covered." }),
}).annotate({
	identifier: "StatusPagePublishResult",
	title: "Status page publish result",
	description: "What a publish request did.",
	examples: [
		wireExample({
			id: "stp_YofPTrK9782DWwcnXhpcCw",
			object: "status_page.publish_result",
			outcome: "published",
			revision: 4,
		}),
	],
})
export type V2StatusPagePublishResult = typeof V2StatusPagePublishResult.Type

export const V2StatusPageBreakGlassToken = Schema.Struct({
	id: StatusPagePublicId,
	object: Schema.Literal("status_page.break_glass_token"),
	token: Schema.String.annotate({
		description:
			"Posts updates straight to the status page while Maple is unreachable. Shown once; store it outside Maple.",
	}),
	token_suffix: Schema.String.annotate({ description: "The last 6 characters, shown on the page later." }),
}).annotate({
	identifier: "StatusPageBreakGlassToken",
	title: "Status page break-glass token",
	description: "A newly issued break-glass token. Issuing one replaces any previous token.",
	examples: [
		wireExample({
			id: "stp_YofPTrK9782DWwcnXhpcCw",
			object: "status_page.break_glass_token",
			token: "mstat_Qm9vZ2xlLWJyZWFrLWdsYXNzLXRva2VuLWV4YW1wbGU",
			token_suffix: "WV4YW1",
		}),
	],
})
export type V2StatusPageBreakGlassToken = typeof V2StatusPageBreakGlassToken.Type

export const V2StatusPagePasswordParams = Schema.Struct({
	password: Schema.String.check(
		Schema.isMinLength(STATUS_PAGE_PASSWORD_MIN_LENGTH),
		Schema.isMaxLength(STATUS_PAGE_PASSWORD_MAX_LENGTH),
	).annotate({
		description: `The password visitors enter, ${STATUS_PAGE_PASSWORD_MIN_LENGTH} to ${STATUS_PAGE_PASSWORD_MAX_LENGTH} characters. Stored only as a slow hash.`,
		examples: ["correct horse battery staple"],
	}),
}).annotate({
	identifier: "StatusPagePasswordParams",
	title: "Status page password parameters",
	description: "Request body for setting a status page password.",
	examples: [wireExample({ password: "correct horse battery staple" })],
})
export type V2StatusPagePasswordParams = typeof V2StatusPagePasswordParams.Type

export const V2StatusPageCustomDomainDnsRecord = Schema.Struct({
	type: Schema.Literals(["CNAME", "TXT"]),
	name: Schema.String.annotate({ description: "The record's name, as your DNS provider asks for it." }),
	value: Schema.String,
	purpose: StatusPageCustomDomainRecordPurpose.annotate({
		description:
			"`routing` sends the hostname to Maple (always needed), `ownership` proves you own the domain (the `_maple-challenge` record is needed before Maple sets a new domain up), `certificate` lets the certificate be issued.",
	}),
}).annotate({
	identifier: "StatusPageCustomDomainDnsRecord",
	title: "Status page custom domain DNS record",
	description: "A DNS record to add at your DNS provider.",
})

export const V2StatusPageCustomDomain = Schema.Struct({
	object: Schema.Literal("status_page_custom_domain"),
	page_id: StatusPagePublicId,
	available: Schema.Boolean.annotate({
		description: "False when this Maple deployment cannot serve pages on custom domains.",
	}),
	cname_target: Schema.NullOr(Schema.String).annotate({
		description: "The hostname to CNAME your custom domain to, or `null` when unavailable.",
	}),
	hostname: Schema.NullOr(Schema.String).annotate({
		description: "The page's custom domain, or `null` when it has none.",
		examples: ["status.acme.com"],
	}),
	status: Schema.NullOr(StatusPageCustomDomainStatus).annotate({
		description:
			"`pending_dns` waits for the DNS records below, `pending_ssl` for the certificate, `active` serves the page, `failed` needs you to act (see `last_error`). `null` without a domain.",
	}),
	dns_records: Schema.Array(V2StatusPageCustomDomainDnsRecord),
	last_error: Schema.NullOr(Schema.String).annotate({
		description: "What the last check found wrong, or `null`.",
	}),
	last_checked_at: Schema.NullOr(Timestamp),
	activated_at: Schema.NullOr(Timestamp).annotate({
		description: "When the domain first served the page.",
	}),
	created_at: Schema.NullOr(Timestamp),
}).annotate({
	identifier: "StatusPageCustomDomain",
	title: "Status page custom domain",
	description:
		"A status page's custom domain (`status.acme.com`). Add the DNS records it lists; Maple checks them every minute at first and the page goes live on the domain once its certificate is issued.",
	examples: [
		wireExample({
			object: "status_page_custom_domain",
			page_id: "stp_YofPTrK9782DWwcnXhpcCw",
			available: true,
			cname_target: "status-domains.maple.dev",
			hostname: "status.acme.com",
			status: "pending_dns",
			dns_records: [
				{
					type: "CNAME",
					name: "status.acme.com",
					value: "status-domains.maple.dev",
					purpose: "routing",
				},
				{
					type: "TXT",
					name: "_maple-challenge.status.acme.com",
					value: "maple-status-page=1c2ba8fdad86fbbe9cdd85449b0e85c6",
					purpose: "ownership",
				},
			],
			last_error: null,
			last_checked_at: "2026-07-15T09:12:00.000Z",
			activated_at: null,
			created_at: "2026-07-15T09:11:00.000Z",
		}),
	],
})
export type V2StatusPageCustomDomain = typeof V2StatusPageCustomDomain.Type

export const V2StatusPageCustomDomainParams = Schema.Struct({
	hostname: StatusPageCustomDomainHostname,
}).annotate({
	identifier: "StatusPageCustomDomainParams",
	title: "Status page custom domain parameters",
	description: "The custom domain to serve the page on. Replaces a different one the page has.",
	examples: [wireExample({ hostname: "status.acme.com" })],
})

const componentStatusField = StatusPageComponentStatus.annotate({
	description:
		"A manual status override: `operational`, `maintenance`, `degraded`, `partial_outage` or `major_outage`.",
})

export const V2StatusPageComponent = Schema.Struct({
	id: StatusPageComponentPublicId,
	object: Schema.Literal("status_page_component").annotate({
		description: 'The object type, always `"status_page_component"`.',
		examples: ["status_page_component"],
	}),
	page_id: StatusPagePublicId,
	name: Schema.String.annotate({ examples: ["API"] }),
	description: Schema.NullOr(Schema.String),
	group: Schema.NullOr(Schema.String).annotate({ description: "Heading the component is listed under." }),
	position: Schema.Number.annotate({ description: "Order on the page, from 0." }),
	monitor_id: Schema.NullOr(UptimeMonitorPublicId).annotate({
		description: "The uptime monitor driving its status and uptime bars, or `null`.",
	}),
	manual_status: Schema.NullOr(componentStatusField),
	show_uptime: Schema.Boolean.annotate({
		description: "Whether the page shows its 90 days of uptime bars.",
	}),
	created_at: Timestamp,
	updated_at: Timestamp,
}).annotate({
	identifier: "StatusPageComponent",
	title: "Status Page Component",
	description:
		"One line on a status page. Its status is the worst of its monitor, the manual override, and active incidents naming it.",
	examples: [
		wireExample({
			id: "stc_YofPTrK9782DWwcnXhpcCw",
			object: "status_page_component",
			page_id: "stp_YofPTrK9782DWwcnXhpcCw",
			name: "API",
			description: null,
			group: null,
			position: 0,
			monitor_id: "upm_YofPTrK9782DWwcnXhpcCw",
			manual_status: null,
			show_uptime: true,
			created_at: "2026-07-01T12:00:00.000Z",
			updated_at: "2026-07-01T12:00:00.000Z",
		}),
	],
})
export type V2StatusPageComponent = typeof V2StatusPageComponent.Type

export const V2StatusPageComponentCreateParams = Schema.Struct({
	name: NonEmptyString.annotate({ examples: ["API"] }),
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	group: Schema.optionalKey(Schema.NullOr(Schema.String)),
	monitor_id: Schema.optionalKey(Schema.NullOr(UptimeMonitorPublicId)),
	manual_status: Schema.optionalKey(Schema.NullOr(componentStatusField)),
	show_uptime: Schema.optionalKey(Schema.Boolean),
}).annotate({
	identifier: "StatusPageComponentCreateParams",
	title: "Status page component create parameters",
	description: "Request body for adding a component; it is appended after the existing ones.",
	examples: [wireExample({ name: "API", monitor_id: "upm_YofPTrK9782DWwcnXhpcCw" })],
})
export type V2StatusPageComponentCreateParams = typeof V2StatusPageComponentCreateParams.Type

export const V2StatusPageComponentUpdateParams = Schema.Struct({
	name: Schema.optionalKey(NonEmptyString),
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	group: Schema.optionalKey(Schema.NullOr(Schema.String)),
	monitor_id: Schema.optionalKey(Schema.NullOr(UptimeMonitorPublicId)),
	manual_status: Schema.optionalKey(Schema.NullOr(componentStatusField)),
	show_uptime: Schema.optionalKey(Schema.Boolean),
}).annotate({
	identifier: "StatusPageComponentUpdateParams",
	title: "Status page component update parameters",
	description: "Request body for updating a component. Omitted fields are left unchanged.",
	examples: [wireExample({ manual_status: "degraded" })],
})
export type V2StatusPageComponentUpdateParams = typeof V2StatusPageComponentUpdateParams.Type

export const V2StatusPageComponentDeleteResponse = Schema.Struct({
	id: StatusPageComponentPublicId,
	object: Schema.Literal("status_page_component"),
	deleted: Schema.Literal(true),
}).annotate({
	identifier: "StatusPageComponentDeleteResponse",
	title: "Status page component delete response",
	description: "Confirmation that a component was removed.",
	examples: [
		wireExample({ id: "stc_YofPTrK9782DWwcnXhpcCw", object: "status_page_component", deleted: true }),
	],
})

export const V2StatusPageComponentReorderParams = Schema.Struct({
	component_ids: Schema.Array(StatusPageComponentPublicId).annotate({
		description: "Every component of the page exactly once, in the new order.",
	}),
}).annotate({
	identifier: "StatusPageComponentReorderParams",
	title: "Status page component reorder parameters",
	description: "The page's components in their new order.",
	examples: [wireExample({ component_ids: ["stc_YofPTrK9782DWwcnXhpcCw"] })],
})

const StatusPageComponentList = ListOf(V2StatusPageComponent).annotate({
	identifier: "StatusPageComponentList",
	title: "Status page component list",
	description: "A page's components in display order.",
})

const configExample = {
	name: "Acme Status",
	slug: "acme-status",
	description: "Live status of Acme's API and dashboard.",
	website_url: "https://acme.example",
	logo_url: null,
	logo_dark_url: null,
	favicon_url: null,
	support_url: "https://acme.example/support",
	privacy_url: "https://acme.example/privacy",
	terms_url: null,
	show_powered_by: true,
	auto_incidents: "draft",
	theme: themeExample,
	components: [
		{
			id: "stc_YofPTrK9782DWwcnXhpcCw",
			name: "API",
			description: null,
			group: null,
			monitor_id: "upm_YofPTrK9782DWwcnXhpcCw",
			manual_status: null,
			show_uptime: true,
		},
		{ name: "Docs", group: "Websites" },
	],
} as const

export const StatusPageConfigTheme = Schema.Struct({
	preset: Schema.optionalKey(themeFields.preset),
	appearance: Schema.optionalKey(themeFields.appearance),
	accent: Schema.optionalKey(themeFields.accent),
	background: Schema.optionalKey(themeFields.background),
	text: Schema.optionalKey(themeFields.text),
	card: Schema.optionalKey(themeFields.card),
	border: Schema.optionalKey(themeFields.border),
	radius: Schema.optionalKey(themeFields.radius),
	font: Schema.optionalKey(themeFields.font),
}).annotate({
	identifier: "StatusPageConfigTheme",
	title: "Status page config theme",
	description: "The page theme. Omitted fields take the default theme's value.",
	examples: [wireExample(themeExample)],
})

const draftComponentFields = {
	name: NonEmptyString.annotate({ examples: ["API"] }),
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	group: Schema.optionalKey(
		Schema.NullOr(Schema.String).annotate({ description: "Heading the component is listed under." }),
	),
	monitor_id: Schema.optionalKey(
		Schema.NullOr(UptimeMonitorPublicId).annotate({
			description: "The uptime monitor (`upm_…`) driving its status, or `null`.",
		}),
	),
	manual_status: Schema.optionalKey(Schema.NullOr(componentStatusField)),
	show_uptime: Schema.optionalKey(
		Schema.Boolean.annotate({ description: "Whether the page shows its uptime bars. Default `true`." }),
	),
}

export const StatusPageConfigComponent = Schema.Struct({
	id: Schema.optionalKey(
		StatusPageComponentPublicId.annotate({
			description: "An existing component of this page (`stc_…`) to update. Omit to add a new one.",
		}),
	),
	...draftComponentFields,
}).annotate({
	identifier: "StatusPageConfigComponent",
	title: "Status page config component",
	description: "One component; its place in the list is its position on the page.",
})
export type StatusPageConfigComponent = typeof StatusPageConfigComponent.Type

/** A component not saved yet: a config component without `id`. */
export const StatusPageDraftComponent = Schema.Struct(draftComponentFields).annotate({
	identifier: "StatusPageDraftComponent",
	title: "Status page draft component",
	description: "A new component; its place in the list is its position on the page.",
})
export type StatusPageDraftComponent = typeof StatusPageDraftComponent.Type

/** Most components one page may have; the config and a single create both refuse more. */
export const MAX_STATUS_PAGE_COMPONENTS = 200

export const V2StatusPageCreateParams = Schema.Struct({
	name: NonEmptyString.annotate({ description: "Page title. Required.", examples: ["Acme Status"] }),
	slug: slugField,
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	website_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	logo_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	logo_dark_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	favicon_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	support_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	privacy_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	terms_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	theme: Schema.optionalKey(V2StatusPageThemeParams),
	show_powered_by: Schema.optionalKey(Schema.Boolean),
	auto_incidents: Schema.optionalKey(autoIncidentsField),
	auto_incident_template: Schema.optionalKey(V2StatusPageAutoIncidentTemplateParams),
	components: Schema.optionalKey(
		Schema.Array(StatusPageDraftComponent)
			.check(Schema.isMaxLength(MAX_STATUS_PAGE_COMPONENTS))
			.annotate({
				description: `The page's components, in display order (at most ${MAX_STATUS_PAGE_COMPONENTS}), created with the page in one write.`,
			}),
	),
	publish: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"`true` publishes the page right after it is created; `false` creates it as a draft, not public until `POST /v2/status_pages/{id}/publish`. Omitted, the page is public and published within a minute.",
		}),
	),
}).annotate({
	identifier: "StatusPageCreateParams",
	title: "Status page create parameters",
	description: "Request body for creating a status page.",
	examples: [wireExample({ name: "Acme Status", slug: "acme-status" })],
})
export type V2StatusPageCreateParams = typeof V2StatusPageCreateParams.Type

export const StatusPageConfig = Schema.Struct({
	version: Schema.optionalKey(
		Schema.String.annotate({
			description:
				"A tag of this document's content as read. Read-only: an apply ignores it; send it back as `if_version` to refuse the apply if the config changed since.",
			examples: ["3k9x2m1q7z"],
		}),
	),
	name: NonEmptyString.annotate({ description: "Page title.", examples: ["Acme Status"] }),
	slug: slugField,
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	website_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	logo_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	logo_dark_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	favicon_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	support_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	privacy_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	terms_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	show_powered_by: Schema.optionalKey(
		Schema.Boolean.annotate({ description: "Whether the page credits Maple. Default `true`." }),
	),
	auto_incidents: Schema.optionalKey(autoIncidentsField),
	auto_incident_template: Schema.optionalKey(V2StatusPageAutoIncidentTemplateParams),
	visibility: Schema.optionalKey(visibilityField),
	theme: Schema.optionalKey(StatusPageConfigTheme),
	components: Schema.Array(StatusPageConfigComponent)
		.check(Schema.isMaxLength(MAX_STATUS_PAGE_COMPONENTS))
		.annotate({
			description: `Every component, in display order (at most ${MAX_STATUS_PAGE_COMPONENTS}). Listed with an \`id\` updates it, without one adds it, and a component left out is deleted.`,
		}),
}).annotate({
	identifier: "StatusPageConfig",
	title: "Status page config",
	description:
		"A whole status page as one document: its settings, visibility, theme and components, without incidents, the break-glass token, the page password or publish state. Applying it replaces the page; omitted optional fields take their defaults.",
	examples: [wireExample(configExample)],
})
export type StatusPageConfig = typeof StatusPageConfig.Type

/** A config as typed so far: name and slug may still be blank or invalid, the preview falls back. */
export const StatusPagePreviewParams = Schema.Struct({
	...Struct.omit(StatusPageConfig.fields, ["version", "name", "slug", "components"]),
	name: Schema.String.annotate({
		description: "Page title; blank previews as `Status page`.",
		examples: ["Acme Status"],
	}),
	slug: Schema.String.annotate({
		description: "The page's address as typed; an invalid one previews as `preview`.",
		examples: ["acme-status"],
	}),
	components: Schema.Array(StatusPageConfigComponent)
		// One more than a page holds: the editor asks for its open component on two monitors.
		.check(Schema.isMaxLength(Num.increment(MAX_STATUS_PAGE_COMPONENTS)))
		.annotate({
			description: `Every component, in display order (at most ${MAX_STATUS_PAGE_COMPONENTS}). Listed with an \`id\`, its bars are the ones the page would show once saved.`,
		}),
}).annotate({
	identifier: "StatusPagePreviewParams",
	title: "Status page preview parameters",
	description:
		"A status page config not saved yet. The preview fills in defaults and falls back to the default theme when the theme is invalid or hard to read.",
	examples: [
		wireExample({
			name: "Acme Status",
			slug: "acme-status",
			components: [{ name: "API", monitor_id: "upm_YofPTrK9782DWwcnXhpcCw" }],
		}),
	],
})
export type StatusPagePreviewParams = typeof StatusPagePreviewParams.Type

/** Optional text as the service stores it: trimmed, blank as `null`. */
const textOrNull = (value: string | null | undefined): string | null => {
	const trimmed = value == null ? "" : Str.trim(value)
	return trimmed.length === 0 ? null : trimmed
}

const hexOrNull = (value: string | null | undefined): string | null => {
	const text = textOrNull(value)
	return text === null ? null : Str.toLowerCase(text)
}

/** The template as stored: blank text `null`, omitted fields as in `base`, keys in one order for the diff. */
export const normalizeAutoIncidentTemplate = (
	template: Partial<StatusPageAutoIncidentTemplate> | undefined,
	base: StatusPageAutoIncidentTemplate = DEFAULT_STATUS_PAGE_AUTO_INCIDENT_TEMPLATE,
): StatusPageAutoIncidentTemplate => {
	const merged = { ...base, ...template }
	return {
		title: textOrNull(merged.title),
		message: textOrNull(merged.message),
		impact: merged.impact,
		delay_minutes: merged.delay_minutes,
	}
}

/**
 * A config as an apply would store it: defaults filled in, text trimmed, blank text `null`,
 * hex colours lower-cased. The apply and every preview of it diff through this.
 */
export const normalizeStatusPageConfig = (config: StatusPageConfig) => {
	const theme = { ...DEFAULT_STATUS_PAGE_THEME, ...config.theme }
	return {
		name: Str.trim(config.name),
		slug: config.slug,
		description: textOrNull(config.description),
		website_url: textOrNull(config.website_url),
		logo_url: textOrNull(config.logo_url),
		logo_dark_url: textOrNull(config.logo_dark_url),
		favicon_url: textOrNull(config.favicon_url),
		support_url: textOrNull(config.support_url),
		privacy_url: textOrNull(config.privacy_url),
		terms_url: textOrNull(config.terms_url),
		show_powered_by: config.show_powered_by ?? true,
		auto_incidents: config.auto_incidents ?? "off",
		auto_incident_template: normalizeAutoIncidentTemplate(config.auto_incident_template),
		visibility: config.visibility ?? "public",
		theme: {
			...theme,
			accent: hexOrNull(theme.accent),
			background: hexOrNull(theme.background),
			text: hexOrNull(theme.text),
			card: hexOrNull(theme.card),
			border: hexOrNull(theme.border),
		},
		components: Arr.map(config.components, (component) => ({
			...Option.match(Option.fromUndefinedOr(component.id), {
				onNone: () => undefined,
				onSome: (id) => ({ id }),
			}),
			name: Str.trim(component.name),
			description: textOrNull(component.description),
			group: textOrNull(component.group),
			monitor_id: component.monitor_id ?? null,
			manual_status: component.manual_status ?? null,
			show_uptime: component.show_uptime ?? true,
		})),
	}
}

const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
/** `JSON.stringify`: `undefined` for a value JSON cannot represent. */
const stringifyJson = (value: unknown): string | undefined => Option.getOrUndefined(encodeJsonOption(value))

/** JSON with object keys sorted at every depth; arrays keep their order. */
const canonicalJson = (value: unknown): string => {
	if (Arr.isArray(value)) return `[${Arr.join(Arr.map(value, canonicalJson), ",")}]`
	if (typeof value === "object" && value !== null)
		return `{${Arr.join(
			Arr.map(
				Arr.filter(Rec.toEntries(value), ([, entry]) => entry !== undefined).sort(([left], [right]) =>
					left < right ? -1 : left > right ? 1 : 0,
				),
				([key, entry]) => `${stringifyJson(key)}:${canonicalJson(entry)}`,
			),
			",",
		)}}`
	return stringifyJson(value) ?? "null"
}

/** cyrb53 over UTF-16 code units: 53 bits, the same in browsers, workerd and Node. */
const cyrb53 = (text: string): number => {
	const seed: readonly [number, number] = [0xdeadbeef, 0x41c6ce57]
	const [a, b] = Arr.reduce(
		Arr.getSomes(Array.from({ length: text.length }, (_, index) => Str.charCodeAt(text, index))),
		seed,
		([h1, h2], code): readonly [number, number] => [
			Math.imul(h1 ^ code, 2654435761),
			Math.imul(h2 ^ code, 1597334677),
		],
	)
	const a1 = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
	const b1 = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a1 ^ (a1 >>> 13), 3266489909)
	return Num.sum(Num.multiply(4294967296, 2097151 & b1), a1 >>> 0)
}

/**
 * The version of a config's content: a hash of its normalized, canonical form, so only an edit
 * to the document changes it. An optimistic-concurrency tag, not a security boundary.
 */
export const statusPageConfigVersion = (config: StatusPageConfig): string =>
	cyrb53(canonicalJson(normalizeStatusPageConfig(config))).toString(36)

const PAGE_CONFIG_FIELDS = [
	"name",
	"slug",
	"description",
	"website_url",
	"logo_url",
	"logo_dark_url",
	"favicon_url",
	"support_url",
	"privacy_url",
	"terms_url",
	"show_powered_by",
	"auto_incidents",
	"auto_incident_template",
	"visibility",
	"theme",
] as const

const COMPONENT_CONFIG_FIELDS = [
	"name",
	"description",
	"group",
	"monitor_id",
	"manual_status",
	"show_uptime",
] as const

/** What an apply changed: page fields, and components by name. */
export interface StatusPageConfigChangeSet {
	readonly fields: ReadonlyArray<(typeof PAGE_CONFIG_FIELDS)[number]>
	readonly created: ReadonlyArray<string>
	readonly updated: ReadonlyArray<string>
	readonly deleted: ReadonlyArray<string>
	readonly reordered: boolean
}

/** Whether an apply changed anything; a no-op apply neither republishes nor audits. */
export const hasStatusPageConfigChanges = (changes: StatusPageConfigChangeSet): boolean =>
	Num.sum(
		Num.sum(Num.sum(changes.fields.length, changes.created.length), changes.updated.length),
		changes.deleted.length,
	) > 0 || changes.reordered

export interface StatusPageConfigChanges extends StatusPageConfigChangeSet {
	/** Ids listed that are not components of the page, or listed twice: the apply refuses both. */
	readonly unknownIds: ReadonlyArray<StatusPageComponentId>
	readonly duplicateIds: ReadonlyArray<StatusPageComponentId>
}

const sameValue = (left: unknown, right: unknown) => stringifyJson(left) === stringifyJson(right)

/** What applying `next` over the page's current config would change; components by name. */
export const diffStatusPageConfig = (
	current: StatusPageConfig,
	next: StatusPageConfig,
): StatusPageConfigChanges => {
	const before = normalizeStatusPageConfig(current)
	// An apply that leaves the template out keeps the page's.
	const template = next.auto_incident_template ?? current.auto_incident_template
	const after = normalizeStatusPageConfig(
		template === undefined ? next : { ...next, auto_incident_template: template },
	)
	const existing = new Map(
		Arr.flatMap(before.components, (component) =>
			component.id === undefined ? [] : [[component.id, component] as const],
		),
	)
	const listedIds = Arr.flatMap(after.components, (component) =>
		component.id === undefined ? [] : [component.id],
	)
	const listed = new Set(listedIds)
	const keptOrder = Arr.filter(listedIds, (id) => existing.has(id))
	return {
		fields: Arr.filter(PAGE_CONFIG_FIELDS, (field) => !sameValue(before[field], after[field])),
		created: Arr.map(
			Arr.filter(after.components, (component) => component.id === undefined),
			(c) => c.name,
		),
		updated: Arr.flatMap(after.components, (component) => {
			const previous = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(component.id), (id) => existing.get(id)),
			)
			if (previous === undefined) return []
			const changed = Arr.some(
				COMPONENT_CONFIG_FIELDS,
				(field) => !sameValue(previous[field], component[field]),
			)
			return changed ? [component.name] : []
		}),
		deleted: Arr.map(
			Arr.filter(
				before.components,
				(component) => component.id !== undefined && !listed.has(component.id),
			),
			(component) => component.name,
		),
		reordered: !sameValue(
			keptOrder,
			Arr.filter([...existing.keys()], (id) => listed.has(id)),
		),
		unknownIds: Arr.filter([...listed], (id) => !existing.has(id)),
		duplicateIds: Arr.filter([...listed], (id) => listedIds.indexOf(id) !== listedIds.lastIndexOf(id)),
	}
}

export const V2StatusPageIncidentUpdate = Schema.Struct({
	id: StatusPageIncidentUpdatePublicId,
	status: StatusPageIncidentStatus,
	body: Schema.String.annotate({ description: "The public message." }),
	source: StatusPageUpdateSource.annotate({
		description: "Where it was posted from: `dashboard`, `api`, `mcp`, `auto` or `break_glass`.",
	}),
	created_at: Timestamp,
}).annotate({ identifier: "StatusPageIncidentUpdate", title: "Status page incident update" })

const scheduledField = Timestamp.annotate({
	description:
		"Maintenance only: the scheduled window bound. At its start the maintenance moves to `in_progress`, at its end to `completed`, each with an automatic update.",
})

/** A public message, up to `STATUS_PAGE_UPDATE_MAX_LENGTH` characters. */
const UpdateBody = NonEmptyString.check(Schema.isMaxLength(STATUS_PAGE_UPDATE_MAX_LENGTH))

const startedAtField = Timestamp.annotate({
	description:
		"Incident only: when it actually began, if before now (not in the future). Defaults to now; maintenance starts at `scheduled_start`.",
})

const resolvedAtField = Timestamp.annotate({
	description:
		"When it actually ended: not in the future and not before `started_at`. Only with a closing status; defaults to now.",
})

export const V2StatusPageIncident = Schema.Struct({
	id: StatusPageIncidentPublicId,
	object: Schema.Literal("status_page_incident").annotate({
		description: 'The object type, always `"status_page_incident"`.',
		examples: ["status_page_incident"],
	}),
	page_id: StatusPagePublicId,
	kind: StatusPageIncidentKind.annotate({ description: "`incident` or scheduled `maintenance`." }),
	title: Schema.String,
	impact: StatusPageIncidentImpact.annotate({
		description: "`none`, `minor`, `major` or `critical`: how hard it hits the components it names.",
	}),
	status: StatusPageIncidentStatus.annotate({
		description:
			"Incidents: `investigating`, `identified`, `monitoring`, `resolved`. Maintenance: `scheduled`, `in_progress`, `completed`.",
	}),
	published: Schema.Boolean.annotate({ description: "Drafts (`false`) are not shown on the page." }),
	scheduled_start: Schema.NullOr(scheduledField),
	scheduled_end: Schema.NullOr(scheduledField),
	auto_complete: Schema.Boolean.annotate({
		description:
			"Maintenance only: `true` completes it when its window ends; `false` keeps it in progress until someone completes it.",
	}),
	started_at: Timestamp,
	resolved_at: Schema.NullOr(Timestamp),
	component_ids: Schema.Array(StatusPageComponentPublicId),
	updates: Schema.Array(V2StatusPageIncidentUpdate).annotate({ description: "Newest first." }),
	created_at: Timestamp,
	updated_at: Timestamp,
}).annotate({
	identifier: "StatusPageIncident",
	title: "Status Page Incident",
	description: "A customer-facing incident or scheduled maintenance, with its public updates.",
	examples: [
		wireExample({
			id: "sti_YofPTrK9782DWwcnXhpcCw",
			object: "status_page_incident",
			page_id: "stp_YofPTrK9782DWwcnXhpcCw",
			kind: "incident",
			title: "Elevated API errors",
			impact: "minor",
			status: "investigating",
			published: true,
			scheduled_start: null,
			scheduled_end: null,
			auto_complete: true,
			started_at: "2026-07-15T09:12:00.000Z",
			resolved_at: null,
			component_ids: ["stc_YofPTrK9782DWwcnXhpcCw"],
			updates: [
				{
					id: "stu_YofPTrK9782DWwcnXhpcCw",
					status: "investigating",
					body: "We are looking into elevated error rates.",
					source: "api",
					created_at: "2026-07-15T09:12:00.000Z",
				},
			],
			created_at: "2026-07-15T09:12:00.000Z",
			updated_at: "2026-07-15T09:12:00.000Z",
		}),
	],
})
export type V2StatusPageIncident = typeof V2StatusPageIncident.Type

export const V2StatusPageIncidentCreateParams = Schema.Struct({
	page_id: StatusPagePublicId,
	kind: Schema.optionalKey(StatusPageIncidentKind.annotate({ description: "Defaults to `incident`." })),
	title: NonEmptyString.annotate({ examples: ["Elevated API errors"] }),
	impact: Schema.optionalKey(
		StatusPageIncidentImpact.annotate({
			description: "Defaults to `minor` for an incident and `none` for maintenance.",
		}),
	),
	status: Schema.optionalKey(
		StatusPageIncidentStatus.annotate({
			description:
				"Defaults to `investigating` for an incident. Open maintenance takes its status from its window: `scheduled` before `scheduled_start`, `in_progress` after; a window that already ended is refused unless `completed`.",
		}),
	),
	body: UpdateBody.annotate({ description: "The first public update." }),
	component_ids: Schema.optionalKey(Schema.Array(StatusPageComponentPublicId)),
	published: Schema.optionalKey(
		Schema.Boolean.annotate({ description: "`false` saves a draft. Defaults to `true`." }),
	),
	scheduled_start: Schema.optionalKey(scheduledField),
	scheduled_end: Schema.optionalKey(scheduledField),
	auto_complete: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Maintenance only: `false` keeps it in progress past its window until someone completes it. Defaults to `true`.",
		}),
	),
	started_at: Schema.optionalKey(startedAtField),
}).annotate({
	identifier: "StatusPageIncidentCreateParams",
	title: "Status page incident create parameters",
	description: "Request body for opening an incident or scheduling maintenance.",
	examples: [
		wireExample({
			page_id: "stp_YofPTrK9782DWwcnXhpcCw",
			title: "Elevated API errors",
			body: "We are looking into elevated error rates.",
		}),
	],
})
export type V2StatusPageIncidentCreateParams = typeof V2StatusPageIncidentCreateParams.Type

export const V2StatusPageIncidentUpdateParams = Schema.Struct({
	title: Schema.optionalKey(NonEmptyString),
	impact: Schema.optionalKey(StatusPageIncidentImpact),
	published: Schema.optionalKey(Schema.Boolean),
	scheduled_start: Schema.optionalKey(Schema.NullOr(scheduledField)),
	scheduled_end: Schema.optionalKey(Schema.NullOr(scheduledField)),
	auto_complete: Schema.optionalKey(Schema.Boolean),
	started_at: Schema.optionalKey(startedAtField),
	resolved_at: Schema.optionalKey(
		resolvedAtField.annotate({
			description:
				"A closed incident or maintenance only: when it actually ended, not in the future and not before `started_at`.",
		}),
	),
	component_ids: Schema.optionalKey(Schema.Array(StatusPageComponentPublicId)),
}).annotate({
	identifier: "StatusPageIncidentUpdateParams",
	title: "Status page incident update parameters",
	description:
		"Request body for editing an incident without posting an update. Omitted fields are left unchanged. A maintenance window must end after it starts; once completed it no longer changes, and while open it must end in the future. A scheduled maintenance cannot move its start into the past (post `in_progress` to start it now); one in progress cannot move its start into the future.",
	examples: [wireExample({ published: true })],
})
export type V2StatusPageIncidentUpdateParams = typeof V2StatusPageIncidentUpdateParams.Type

export const V2StatusPageIncidentPostUpdateParams = Schema.Struct({
	status: StatusPageIncidentStatus,
	body: UpdateBody.annotate({ description: "The public message." }),
	impact: Schema.optionalKey(StatusPageIncidentImpact),
	component_ids: Schema.optionalKey(Schema.Array(StatusPageComponentPublicId)),
	resolved_at: Schema.optionalKey(resolvedAtField),
}).annotate({
	identifier: "StatusPageIncidentPostUpdateParams",
	title: "Status page incident post-update parameters",
	description: "A public update; `resolved` or `completed` closes the incident.",
	examples: [wireExample({ status: "resolved", body: "Error rates are back to normal." })],
})
export type V2StatusPageIncidentPostUpdateParams = typeof V2StatusPageIncidentPostUpdateParams.Type

export const V2StatusPageIncidentDeleteResponse = Schema.Struct({
	id: StatusPageIncidentPublicId,
	object: Schema.Literal("status_page_incident"),
	deleted: Schema.Literal(true),
}).annotate({
	identifier: "StatusPageIncidentDeleteResponse",
	title: "Status page incident delete response",
	description: "Confirmation that an incident was deleted.",
	examples: [
		wireExample({ id: "sti_YofPTrK9782DWwcnXhpcCw", object: "status_page_incident", deleted: true }),
	],
})

const IncidentsQuery = Schema.Struct({
	...ListQuery.fields,
	page_id: Schema.optional(
		StatusPagePublicId.annotate({ description: "Only this page's incidents (`stp_…`)." }),
	),
	state: Schema.optional(
		Schema.Literals(["open", "closed", "all"]).annotate({
			description: "`open` (the default) is unresolved incidents and maintenance not yet completed.",
			examples: ["open"],
		}),
	),
}).annotate({
	identifier: "StatusPageIncidentListQuery",
	title: "Status page incident list query",
	description: "Pagination plus optional page and state filters.",
})

const [
	pageNotFound,
	componentNotFound,
	incidentNotFound,
	validation,
	slugTaken,
	conflict,
	persistence,
	customDomainNotFound,
	customDomainTaken,
	customDomainsUnavailable,
] = publicErrors(
	StatusPageNotFoundError,
	StatusPageComponentNotFoundError,
	StatusPageIncidentNotFoundError,
	StatusPageValidationError,
	StatusPageSlugTakenError,
	StatusPageConflictError,
	StatusPagePersistenceError,
	StatusPageCustomDomainNotFoundError,
	StatusPageCustomDomainTakenError,
	StatusPageCustomDomainsUnavailableError,
)

const StatusPageList = ListOf(V2StatusPage).annotate({
	identifier: "StatusPageList",
	title: "Status page list",
	description: "A cursor-paginated page of status pages.",
})

const StatusPageIncidentList = ListOf(V2StatusPageIncident).annotate({
	identifier: "StatusPageIncidentList",
	title: "Status page incident list",
	description: "A cursor-paginated page of status page incidents, newest first.",
})

const ApplyConfigQuery = Schema.Struct({
	if_version: Schema.optional(
		Schema.String.annotate({
			description:
				"The `version` the document was read with. When the page's config has changed since, the apply answers 409 `status_page_conflict` and changes nothing.",
		}),
	),
}).annotate({
	identifier: "StatusPageConfigApplyQuery",
	title: "Status page config apply query",
	description: "An optional precondition on the config version.",
})

const pageParams = { id: StatusPagePublicId }
const componentParams = { id: StatusPagePublicId, component_id: StatusPageComponentPublicId }
const writeNote = "Requires the `status_pages:write` scope and a caller with at least the engineer role."
const adminNote = "Requires the `status_pages:write` scope and an org-admin caller."

export class V2StatusPagesApiGroup extends HttpApiGroup.make("statusPages")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: ListQuery,
			success: StatusPageList,
			error: [V2ParameterInvalid.schema, persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listStatusPages",
					summary: "List status pages",
					description:
						"Returns your organization's status pages, oldest first. Cursor-paginated. Requires the `status_pages:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("create", "/", {
			payload: V2StatusPageCreateParams,
			success: V2StatusPage,
			error: [V2InsufficientPermissions.schema, validation, slugTaken, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "createStatusPage",
				summary: "Create a status page",
				description: `Creates a status page with its components in one write. It is published within a minute, right away with \`publish: true\`, or created as a draft with \`publish: false\`. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("preview", "/preview", {
			payload: StatusPagePreviewParams,
			success: StatusPagePublicSnapshot,
			error: [V2ParameterInvalid.schema, validation, persistence],
		})
			.annotate(EndpointAccess, requires("telemetry:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "previewStatusPage",
					summary: "Preview a status page",
					description:
						"Builds the snapshot a draft config would publish, from your organization's real uptime history. Writes nothing. Requires the `status_pages:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: pageParams,
			success: V2StatusPage,
			error: [pageNotFound, persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getStatusPage",
					summary: "Retrieve a status page",
					description:
						"Returns a status page by its `stp_…` ID. Requires the `status_pages:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("view", "/:id/view", {
			params: pageParams,
			success: StatusPagePublicSnapshot,
			error: [pageNotFound, persistence],
		})
			.annotate(EndpointAccess, requires("telemetry:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "viewStatusPage",
					summary: "View a status page",
					description:
						"Builds the page as visitors would see it now, whatever its visibility: how members read an `internal` page. Writes nothing. Requires the `status_pages:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.patch("update", "/:id", {
			params: pageParams,
			payload: V2StatusPageUpdateParams,
			success: V2StatusPage,
			error: [V2InsufficientPermissions.schema, pageNotFound, validation, slugTaken, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "updateStatusPage",
				summary: "Update a status page",
				description: `Updates a status page; omitted fields are unchanged. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/:id", {
			params: pageParams,
			success: V2StatusPageDeleteResponse,
			error: [V2InsufficientPermissions.schema, pageNotFound, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "deleteStatusPage",
				summary: "Delete a status page",
				description: `Deletes a status page with its components and incidents, and takes it offline. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("publish", "/:id/publish", {
			params: pageParams,
			success: V2StatusPagePublishResult,
			error: [V2InsufficientPermissions.schema, pageNotFound, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "publishStatusPage",
				summary: "Publish a status page",
				description: `Publishes the page now instead of within the minute, making a draft public first. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("rotateBreakGlass", "/:id/rotate_break_glass", {
			params: pageParams,
			success: V2StatusPageBreakGlassToken,
			error: [V2InsufficientPermissions.schema, pageNotFound, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "rotateStatusPageBreakGlassToken",
				summary: "Issue a break-glass token",
				description: `Issues a new break-glass token, replacing any previous one, and returns it once. ${adminNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.delete("revokeBreakGlass", "/:id/break_glass", {
			params: pageParams,
			success: V2StatusPage,
			error: [V2InsufficientPermissions.schema, pageNotFound, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "revokeStatusPageBreakGlassToken",
				summary: "Revoke the break-glass token",
				description: `Revokes the page's break-glass token. ${adminNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.put("setPassword", "/:id/password", {
			params: pageParams,
			payload: V2StatusPagePasswordParams,
			success: V2StatusPage,
			error: [V2InsufficientPermissions.schema, pageNotFound, validation, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "setStatusPagePassword",
				summary: "Set a status page password",
				description: `Sets or replaces the password visitors enter on a \`password\` page; replacing it signs every visitor out. Setting one does not change the visibility. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.delete("removePassword", "/:id/password", {
			params: pageParams,
			success: V2StatusPage,
			error: [V2InsufficientPermissions.schema, pageNotFound, validation, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "removeStatusPagePassword",
				summary: "Remove a status page password",
				description: `Removes the page password. A \`password\` page must be made \`public\` or \`internal\` first. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.get("getCustomDomain", "/:id/custom_domain", {
			params: pageParams,
			success: V2StatusPageCustomDomain,
			error: [pageNotFound, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "getStatusPageCustomDomain",
				summary: "Retrieve a status page's custom domain",
				description:
					"Returns the page's custom domain with its status and the DNS records to add, or `hostname: null` without one. Requires the `status_pages:read` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.put("setCustomDomain", "/:id/custom_domain", {
			params: pageParams,
			payload: V2StatusPageCustomDomainParams,
			success: V2StatusPageCustomDomain,
			error: [
				V2InsufficientPermissions.schema,
				pageNotFound,
				validation,
				customDomainTaken,
				customDomainsUnavailable,
				persistence,
			],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "setStatusPageCustomDomain",
				summary: "Set a status page's custom domain",
				description: `Serves the page on a subdomain you control, like \`status.acme.com\`, replacing a different one it has; the same hostname again changes nothing. Add the returned DNS records: Maple sets a new domain up once it finds the ownership TXT record, and the page goes live there once the certificate is issued. A hostname held by a page that never proved it owns the domain answers 409 with the record that claims it. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.delete("removeCustomDomain", "/:id/custom_domain", {
			params: pageParams,
			success: V2StatusPageCustomDomain,
			error: [V2InsufficientPermissions.schema, pageNotFound, customDomainNotFound, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "removeStatusPageCustomDomain",
				summary: "Remove a status page's custom domain",
				description: `Stops serving the page on its custom domain within a minute. The page stays up at its Maple address. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("checkCustomDomain", "/:id/custom_domain/check", {
			params: pageParams,
			success: V2StatusPageCustomDomain,
			error: [
				V2InsufficientPermissions.schema,
				pageNotFound,
				customDomainNotFound,
				customDomainsUnavailable,
				persistence,
			],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "checkStatusPageCustomDomain",
				summary: "Check a status page's custom domain now",
				description: `Checks the domain's DNS and certificate now instead of waiting for the next scheduled check, and retries a failed certificate. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.get("getConfig", "/:id/config", {
			params: pageParams,
			success: StatusPageConfig,
			error: [pageNotFound, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "getStatusPageConfig",
				summary: "Retrieve a status page config",
				description:
					"Returns the page's settings, theme and components as one document, the body `PUT …/config` takes, with its `version`. Requires the `status_pages:read` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.put("applyConfig", "/:id/config", {
			params: pageParams,
			query: ApplyConfigQuery,
			payload: StatusPageConfig,
			success: StatusPageConfig,
			error: [
				V2InsufficientPermissions.schema,
				V2ParameterInvalid.schema,
				pageNotFound,
				validation,
				slugTaken,
				conflict,
				persistence,
			],
		})
			// A misspelt key would otherwise be dropped and its field reset to the default.
			.annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
			.annotateMerge(
				OpenApi.annotations({
					identifier: "applyStatusPageConfig",
					summary: "Apply a status page config",
					description: `Replaces the page with the document in one write: components listed with an \`id\` are updated, without one created, and left out deleted; list order is display order. Any invalid part, or a key the document does not define, rejects the whole document. With \`if_version\`, a config that changed since that version was read answers 409 and nothing is written; status flips and publishes do not change it. Returns the applied config. ${writeNote}`,
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("listComponents", "/:id/components", {
			params: pageParams,
			query: ListQuery,
			success: StatusPageComponentList,
			error: [V2ParameterInvalid.schema, pageNotFound, persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listStatusPageComponents",
					summary: "List status page components",
					description:
						"Returns a page's components in display order. Requires the `status_pages:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("createComponent", "/:id/components", {
			params: pageParams,
			payload: V2StatusPageComponentCreateParams,
			success: V2StatusPageComponent,
			error: [V2InsufficientPermissions.schema, pageNotFound, validation, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "createStatusPageComponent",
				summary: "Add a status page component",
				description: `Adds a component after the existing ones; a page holds at most ${MAX_STATUS_PAGE_COMPONENTS}. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("reorderComponents", "/:id/components/reorder", {
			params: pageParams,
			payload: V2StatusPageComponentReorderParams,
			success: StatusPageComponentList,
			error: [V2InsufficientPermissions.schema, pageNotFound, validation, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "reorderStatusPageComponents",
				summary: "Reorder status page components",
				description: `Sets the display order; the list must name every component once. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.patch("updateComponent", "/:id/components/:component_id", {
			params: componentParams,
			payload: V2StatusPageComponentUpdateParams,
			success: V2StatusPageComponent,
			error: [
				V2InsufficientPermissions.schema,
				pageNotFound,
				componentNotFound,
				validation,
				persistence,
			],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "updateStatusPageComponent",
				summary: "Update a status page component",
				description: `Updates a component; omitted fields are unchanged. ${writeNote}`,
			}),
		),
	)
	.add(
		HttpApiEndpoint.delete("deleteComponent", "/:id/components/:component_id", {
			params: componentParams,
			success: V2StatusPageComponentDeleteResponse,
			error: [
				V2InsufficientPermissions.schema,
				pageNotFound,
				componentNotFound,
				validation,
				persistence,
			],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "deleteStatusPageComponent",
				summary: "Remove a status page component",
				description: `Removes a component from its page. ${writeNote}`,
			}),
		),
	)
	.prefix("/v2/status_pages")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Status Pages",
			description:
				"Public status pages for your customers, served from edge storage so they stay up when Maple does not. Components follow your uptime monitors.",
		}),
	)
	.annotate(
		EndpointAccess,
		handlerChecks("status_pages:edit", "status_pages:access", "status_pages:break_glass"),
	) {}

export class V2StatusPageIncidentsApiGroup extends HttpApiGroup.make("statusPageIncidents")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: IncidentsQuery,
			success: StatusPageIncidentList,
			error: [V2ParameterInvalid.schema, pageNotFound, persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listStatusPageIncidents",
					summary: "List status page incidents",
					description:
						"Returns incidents and maintenance across your pages or one page, newest first. Requires the `status_page_incidents:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("create", "/", {
			payload: V2StatusPageIncidentCreateParams,
			success: V2StatusPageIncident,
			error: [pageNotFound, validation, persistence],
		})
			.annotate(EndpointAccess, requires("status_page_incidents:post"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "createStatusPageIncident",
					summary: "Open a status page incident",
					description:
						"Opens an incident or schedules maintenance with its first public update. Published unless `published` is `false`. Requires the `status_page_incidents:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: { id: StatusPageIncidentPublicId },
			success: V2StatusPageIncident,
			error: [incidentNotFound, persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getStatusPageIncident",
					summary: "Retrieve a status page incident",
					description:
						"Returns an incident with its updates. Requires the `status_page_incidents:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.patch("update", "/:id", {
			params: { id: StatusPageIncidentPublicId },
			payload: V2StatusPageIncidentUpdateParams,
			success: V2StatusPageIncident,
			error: [incidentNotFound, pageNotFound, validation, persistence],
		})
			.annotate(EndpointAccess, requires("status_page_incidents:post"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "updateStatusPageIncident",
					summary: "Update a status page incident",
					description:
						"Edits the title, impact, components, window or published flag without posting an update. Requires the `status_page_incidents:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/:id", {
			params: { id: StatusPageIncidentPublicId },
			success: V2StatusPageIncidentDeleteResponse,
			error: [incidentNotFound, pageNotFound, validation, persistence],
		})
			.annotate(EndpointAccess, requires("status_page_incidents:post"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "deleteStatusPageIncident",
					summary: "Delete a status page incident",
					description:
						"Deletes an incident and its updates from the page. Requires the `status_page_incidents:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("postUpdate", "/:id/updates", {
			params: { id: StatusPageIncidentPublicId },
			payload: V2StatusPageIncidentPostUpdateParams,
			success: V2StatusPageIncident,
			error: [incidentNotFound, pageNotFound, validation, persistence],
		})
			.annotate(EndpointAccess, requires("status_page_incidents:post"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "postStatusPageIncidentUpdate",
					summary: "Post a status page update",
					description:
						"Posts a public update and moves the incident to its status; `resolved` or `completed` closes it. Requires the `status_page_incidents:write` scope.",
				}),
			),
	)
	.prefix("/v2/status_page_incidents")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Status Page Incidents",
			description:
				"Customer-facing incidents and scheduled maintenance on your status pages, separate from internal alert incidents.",
		}),
	) {}
