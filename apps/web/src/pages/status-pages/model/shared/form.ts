import {
	StatusPageAutoIncidents,
	StatusPageComponentId,
	StatusPageComponentStatus,
	StatusPageIncidentId,
	StatusPageIncidentImpact,
	StatusPageIncidentKind,
	StatusPageIncidentStatus,
	UptimeMonitorId,
} from "@maple/domain"
import type {
	V2StatusPage,
	V2StatusPageComponent,
	V2StatusPageComponentCreateParams,
	V2StatusPageIncident,
	V2StatusPageIncidentCreateParams,
	V2StatusPageIncidentPostUpdateParams,
	V2StatusPageIncidentUpdateParams,
	V2StatusPageUpdateParams,
} from "@maple/domain/http/v2"
import {
	STATUS_PAGE_HEX_COLOR_PATTERN,
	StatusPageThemeAppearance,
	StatusPageThemeFont,
	StatusPageThemePreset,
	StatusPageThemeRadius,
	type StatusPageTheme,
	themeContrastIssue,
	STATUS_PAGE_MAX_URL_LENGTH,
	STATUS_PAGE_AUTO_INCIDENT_TITLE_MAX,
	STATUS_PAGE_UPDATE_MAX_LENGTH,
	STATUS_PAGE_IMAGE_TYPES,
	STATUS_PAGE_MAX_IMAGE_BYTES,
	isStatusPageImageDataUrl,
	incidentTransitionIssue,
} from "@maple/domain/status-page"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, DateTime, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { closingStatus, STATUSES_OF_KIND } from "./derive"
import { slugIssue } from "./slug"

// The editor's drafts: each form as its inputs hold it, and the payloads built from them.

// COMPONENTS

export const ComponentTextField = Schema.Literals([
	"name",
	"description",
	"group",
	"monitorId",
	"manualStatus",
])

export type ComponentTextField = typeof ComponentTextField.Type

export const ComponentForm = Schema.Struct({
	/** The component being edited; `null` adds one. */
	editingId: Schema.NullOr(StatusPageComponentId),
	name: Schema.String,
	description: Schema.String,
	group: Schema.String,
	/** The linked monitor's id, `""` for none. */
	monitorId: Schema.String,
	/** The override, `""` to follow the monitor and incidents. */
	manualStatus: Schema.String,
	showUptime: Schema.Boolean,
})

export type ComponentForm = typeof ComponentForm.Type

export const emptyComponentForm: ComponentForm = {
	editingId: null,
	name: "",
	description: "",
	group: "",
	monitorId: "",
	manualStatus: "",
	showUptime: true,
}

export const componentFormOf = (component: V2StatusPageComponent): ComponentForm => ({
	editingId: component.id,
	name: component.name,
	description: component.description ?? "",
	group: component.group ?? "",
	monitorId: component.monitor_id ?? "",
	manualStatus: component.manual_status ?? "",
	showUptime: component.show_uptime,
})

/** A typed value trimmed, or `null` when nothing is left. */
export const orNull = (value: string): string | null => (Str.trim(value) === "" ? null : Str.trim(value))

const decodeMonitorId = Schema.decodeUnknownOption(UptimeMonitorId)

const decodeComponentStatus = Schema.decodeUnknownOption(StatusPageComponentStatus)

/** The whole component, sent on create and update alike so a cleared field is cleared. */
export const componentPayload = (form: ComponentForm): V2StatusPageComponentCreateParams => ({
	name: Str.trim(form.name),
	description: orNull(form.description),
	group: orNull(form.group),
	monitor_id: Option.getOrNull(decodeMonitorId(form.monitorId)),
	manual_status: Option.getOrNull(decodeComponentStatus(form.manualStatus)),
	show_uptime: form.showUptime,
})

// INCIDENTS

export const IncidentTextField = Schema.Literals([
	"title",
	"impact",
	"status",
	"body",
	"scheduledStart",
	"scheduledEnd",
	"startedAt",
])

export type IncidentTextField = typeof IncidentTextField.Type

export const IncidentForm = Schema.Struct({
	kind: StatusPageIncidentKind,
	title: Schema.String,
	impact: StatusPageIncidentImpact,
	status: StatusPageIncidentStatus,
	componentIds: Schema.Array(StatusPageComponentId),
	body: Schema.String,
	/** `false` saves a draft visitors do not see; set by the button that sends it. */
	isPublished: Schema.Boolean,
	/** Maintenance only: the window as `datetime-local` values, in the viewer's time zone. */
	scheduledStart: Schema.String,
	scheduledEnd: Schema.String,
	/** Maintenance only: completes on its own when the window ends. */
	autoComplete: Schema.Boolean,
	/** Incident only: when it began, as a `datetime-local` value; blank is when it is posted. */
	startedAt: Schema.String,
})

export type IncidentForm = typeof IncidentForm.Type

export const emptyIncidentForm = (kind: StatusPageIncidentKind): IncidentForm => ({
	kind,
	title: "",
	impact: kind === "incident" ? "minor" : "none",
	status: kind === "incident" ? "investigating" : "scheduled",
	componentIds: [],
	body: "",
	isPublished: true,
	scheduledStart: "",
	scheduledEnd: "",
	autoComplete: true,
	startedAt: "",
})

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/u

/** A `datetime-local` value read as wall-clock time in `timeZone`, as an ISO instant. */
export const localToIso = (value: string, timeZone: string): Option.Option<string> => {
	const match = LOCAL_DATE_TIME.exec(value)
	if (match === null) return Option.none()
	const [year, month, day, hour, minute] = Arr.map(match.slice(1), Number)
	// The pattern has five groups, so each part is present once it matched.
	if (
		year === undefined ||
		month === undefined ||
		day === undefined ||
		hour === undefined ||
		minute === undefined
	)
		return Option.none()
	return Option.map(
		DateTime.makeZoned({ year, month, day, hour, minute }, { timeZone, adjustForTimeZone: true }),
		DateTime.formatIso,
	)
}

/** An instant as a `datetime-local` value in `timeZone`; `""` for none. */
export const isoToLocal = (value: string | null, timeZone: string): string =>
	value === null
		? ""
		: Option.match(DateTime.makeZoned(value, { timeZone }), {
				onNone: () => "",
				onSome: (zoned) => Str.slice(0, 16)(DateTime.formatIsoOffset(zoned)),
			})

const UPDATE_MAX_LENGTH_LABEL = STATUS_PAGE_UPDATE_MAX_LENGTH.toLocaleString("en-US")

/** An update message longer than the API takes, or `null`. */
export const updateBodyLengthIssue = (body: string): string | null => {
	const length = Str.trim(body).length
	return length > STATUS_PAGE_UPDATE_MAX_LENGTH
		? `Keep it under ${UPDATE_MAX_LENGTH_LABEL} characters (${length.toLocaleString("en-US")} now).`
		: null
}

/** A typed instant after `nowMs`, which the API refuses for when something started or ended. */
const isFuture = (iso: string, nowMs: number): boolean => iso > DateTime.formatIso(DateTime.makeUnsafe(nowMs))

/**
 * Maintenance takes its status from its window: scheduled until it starts, in progress once its
 * start has come, so what visitors see never contradicts the times.
 */
export const withMaintenanceStatus = (form: IncidentForm, timeZone: string, nowMs: number): IncidentForm =>
	form.kind !== "maintenance"
		? form
		: {
				...form,
				status: Option.exists(localToIso(form.scheduledStart, timeZone), (start) =>
					isFuture(start, nowMs),
				)
					? "scheduled"
					: "in_progress",
			}

/** What stops the incident from being sent, by field; `null` where nothing does. */
export type IncidentIssues = Readonly<{
	title: string | null
	body: string | null
	window: string | null
	started: string | null
}>

export const incidentIssues = (form: IncidentForm, timeZone: string, nowMs: number): IncidentIssues => {
	const start = localToIso(form.scheduledStart, timeZone)
	const end = localToIso(form.scheduledEnd, timeZone)
	return {
		title: Str.trim(form.title) === "" ? "Add a title." : null,
		body: Str.trim(form.body) === "" ? "Write the first update." : updateBodyLengthIssue(form.body),
		window:
			form.kind !== "maintenance"
				? null
				: Option.isNone(start) || Option.isNone(end)
					? "Set when the maintenance starts and ends."
					: start.value >= end.value
						? "The maintenance must end after it starts."
						: isFuture(end.value, nowMs)
							? null
							: "The maintenance must end in the future.",
		started:
			form.kind === "incident" &&
			Option.exists(localToIso(form.startedAt, timeZone), (started) => isFuture(started, nowMs))
				? "It can't start in the future."
				: null,
	}
}

export const hasIncidentIssues = (issues: IncidentIssues): boolean =>
	Arr.some(Rec.values(issues), (issue) => issue !== null)

export const incidentPayload = (
	form: IncidentForm,
	pageId: V2StatusPage["id"],
	timeZone: string,
): V2StatusPageIncidentCreateParams => {
	const base: V2StatusPageIncidentCreateParams = {
		page_id: pageId,
		kind: form.kind,
		title: Str.trim(form.title),
		impact: form.impact,
		status: form.status,
		body: Str.trim(form.body),
		component_ids: form.componentIds,
		published: form.isPublished,
	}
	if (form.kind !== "maintenance")
		return Option.match(localToIso(form.startedAt, timeZone), {
			onNone: () => base,
			onSome: (startedAt) => ({ ...base, started_at: startedAt }),
		})
	return Option.match(
		Option.all([localToIso(form.scheduledStart, timeZone), localToIso(form.scheduledEnd, timeZone)]),
		{
			onNone: () => base,
			onSome: ([start, end]) => ({
				...base,
				scheduled_start: start,
				scheduled_end: end,
				auto_complete: form.autoComplete,
			}),
		},
	)
}

// INCIDENT DETAILS

export const IncidentEditField = Schema.Literals(["title", "impact", "start", "end"])

export type IncidentEditField = typeof IncidentEditField.Type

/** An incident's title, impact, times and components, edited without posting an update. */
export const IncidentEditForm = Schema.Struct({
	incidentId: StatusPageIncidentId,
	kind: StatusPageIncidentKind,
	status: StatusPageIncidentStatus,
	title: Schema.String,
	impact: StatusPageIncidentImpact,
	componentIds: Schema.Array(StatusPageComponentId),
	/**
	 * `datetime-local` values in the viewer's zone: the window for maintenance, when it started
	 * and ended for an incident (`""` while open).
	 */
	start: Schema.String,
	end: Schema.String,
	/** Maintenance only. */
	autoComplete: Schema.Boolean,
})

export type IncidentEditForm = typeof IncidentEditForm.Type

/** The times an incident's Edit details shows: the maintenance window, or started and ended. */
const savedTimes = (incident: V2StatusPageIncident) =>
	incident.kind === "maintenance"
		? { start: incident.scheduled_start, end: incident.scheduled_end }
		: { start: incident.started_at, end: incident.resolved_at }

export const incidentEditFormOf = (incident: V2StatusPageIncident, timeZone: string): IncidentEditForm => {
	const times = savedTimes(incident)
	return {
		incidentId: incident.id,
		kind: incident.kind,
		status: incident.status,
		title: incident.title,
		impact: incident.impact,
		componentIds: incident.component_ids,
		start: isoToLocal(times.start, timeZone),
		end: isoToLocal(times.end, timeZone),
		autoComplete: incident.auto_complete,
	}
}

/** Which times Edit details offers: an open maintenance window, an incident's start, a closed one's end. */
export const editableTimes = (
	form: Pick<IncidentEditForm, "kind" | "status">,
): Readonly<{ start: boolean; end: boolean }> =>
	form.kind === "maintenance"
		? { start: form.status !== "completed", end: form.status !== "completed" }
		: { start: true, end: form.status === "resolved" }

/** What stops the edit from being saved, by field; `null` where nothing does. */
export const incidentEditIssues = (
	form: IncidentEditForm,
	timeZone: string,
	nowMs: number,
): Readonly<{ title: string | null; times: string | null }> => {
	const editable = editableTimes(form)
	const start = localToIso(form.start, timeZone)
	const end = localToIso(form.end, timeZone)
	const times = (): string | null => {
		if (form.kind === "maintenance") {
			if (!editable.start) return null
			if (Option.isNone(start) || Option.isNone(end)) return "Set when the maintenance starts and ends."
			return end.value > start.value ? null : "The maintenance must end after it starts."
		}
		if (Option.isNone(start)) return "Set when it started."
		if (isFuture(start.value, nowMs)) return "It can't start in the future."
		if (!editable.end) return null
		if (Option.isNone(end)) return "Set when it ended."
		if (isFuture(end.value, nowMs)) return "It can't end in the future."
		return end.value < start.value ? "It can't end before it started." : null
	}
	return { title: Str.trim(form.title) === "" ? "Add a title." : null, times: times() }
}

/**
 * Title and components always; impact for an incident; a time only when it was changed, so a
 * value saved to the second is not rounded to the minute by an unrelated edit.
 */
export const incidentEditPayload = (
	form: IncidentEditForm,
	incident: V2StatusPageIncident,
	timeZone: string,
): V2StatusPageIncidentUpdateParams => {
	const saved = incidentEditFormOf(incident, timeZone)
	const editable = editableTimes(form)
	const changed = (field: "start" | "end"): Option.Option<string> =>
		editable[field] && form[field] !== saved[field] ? localToIso(form[field], timeZone) : Option.none()
	const start = Option.getOrUndefined(changed("start"))
	const end = Option.getOrUndefined(changed("end"))
	const base = { title: Str.trim(form.title), component_ids: form.componentIds }
	return form.kind === "maintenance"
		? {
				...base,
				...Option.match(Option.fromUndefinedOr(start), {
					onNone: () => undefined,
					onSome: (start) => ({ scheduled_start: start }),
				}),
				...Option.match(Option.fromUndefinedOr(end), {
					onNone: () => undefined,
					onSome: (end) => ({ scheduled_end: end }),
				}),
				...(form.autoComplete === incident.auto_complete
					? undefined
					: { auto_complete: form.autoComplete }),
			}
		: {
				...base,
				impact: form.impact,
				...Option.match(Option.fromUndefinedOr(start), {
					onNone: () => undefined,
					onSome: (start) => ({ started_at: start }),
				}),
				...Option.match(Option.fromUndefinedOr(end), {
					onNone: () => undefined,
					onSome: (end) => ({ resolved_at: end }),
				}),
			}
}

// UPDATES

export const UpdateForm = Schema.Struct({
	incidentId: StatusPageIncidentId,
	kind: StatusPageIncidentKind,
	status: StatusPageIncidentStatus,
	body: Schema.String,
	/** With the closing status: when it ended, as a `datetime-local` value; blank is when it is posted. */
	endedAt: Schema.String,
})

export type UpdateForm = typeof UpdateForm.Type

/** Why the API refuses moving the incident to this status at `nowMs`, or null: the rule `postUpdate` applies. */
export const updateStatusIssue = (
	incident: Pick<V2StatusPageIncident, "kind" | "status" | "scheduled_start" | "scheduled_end">,
	status: StatusPageIncidentStatus,
	nowMs: number,
): string | null =>
	incidentTransitionIssue(incident.kind, incident.status, status, {
		scheduledStart: incident.scheduled_start === null ? null : toEpochMs(incident.scheduled_start),
		scheduledEnd: incident.scheduled_end === null ? null : toEpochMs(incident.scheduled_end),
		now: nowMs,
	})

/** The next status along, or the closing one for Resolve. */
export const updateFormFor = (
	incident: {
		readonly id: StatusPageIncidentId
		readonly kind: StatusPageIncidentKind
		readonly status: StatusPageIncidentStatus
	},
	isResolving: boolean,
): UpdateForm => {
	const statuses: ReadonlyArray<StatusPageIncidentStatus> = STATUSES_OF_KIND[incident.kind]
	const next = statuses[Num.increment(statuses.indexOf(incident.status))] ?? incident.status
	const status = isResolving ? closingStatus(incident.kind) : next
	return {
		incidentId: incident.id,
		kind: incident.kind,
		status,
		body: isResolving
			? incident.kind === "incident"
				? "This incident has been resolved."
				: "The maintenance is complete."
			: "",
		endedAt: "",
	}
}

/** A typed end in the future or before the incident started, which the API refuses; `null` otherwise. */
export const endedIssue = (
	form: UpdateForm,
	startedAt: string,
	timeZone: string,
	nowMs: number,
): string | null =>
	form.status !== closingStatus(form.kind)
		? null
		: Option.match(localToIso(form.endedAt, timeZone), {
				onNone: () => null,
				onSome: (ended) =>
					isFuture(ended, nowMs)
						? "It can't end in the future."
						: ended < startedAt
							? "It can't end before it started."
							: null,
			})

/** The end time goes only with the closing status, and only once typed. */
export const updatePayload = (form: UpdateForm, timeZone: string): V2StatusPageIncidentPostUpdateParams => {
	const base = { status: form.status, body: Str.trim(form.body) }
	return form.status !== closingStatus(form.kind)
		? base
		: Option.match(localToIso(form.endedAt, timeZone), {
				onNone: () => base,
				onSome: (resolved_at) => ({ ...base, resolved_at }),
			})
}

// SETTINGS

export const SettingsTextField = Schema.Literals([
	"name",
	"slug",
	"description",
	"websiteUrl",
	"privacyUrl",
	"termsUrl",
	"supportUrl",
	"logoUrl",
	"logoDarkUrl",
	"faviconUrl",
	"autoIncidents",
	"autoIncidentTitle",
	"autoIncidentMessage",
	"autoIncidentImpact",
	"autoIncidentDelay",
])

export type SettingsTextField = typeof SettingsTextField.Type

/** The page fields the Appearance tab edits; the rest are on the Settings tab. */
export const BRANDING_FIELDS = ["logoUrl", "logoDarkUrl", "faviconUrl"] as const

/** A logo or favicon field: an https URL or an uploaded image. */
export const BrandingField = Schema.Literals(BRANDING_FIELDS)

export type BrandingField = typeof BrandingField.Type

/** The page fields Appearance edits (what visitors see besides the name); the rest are Basic settings. */
const APPEARANCE_FIELDS: ReadonlyArray<SettingsTextField> = [
	...BRANDING_FIELDS,
	"websiteUrl",
	"privacyUrl",
	"termsUrl",
	"supportUrl",
]

const isAppearanceField = (field: SettingsTextField): boolean =>
	Arr.some(APPEARANCE_FIELDS, (appearance) => appearance === field)

/** The theme's colour inputs, as typed; blank means the preset's colour. */
export const ThemeColorField = Schema.Literals(["accent", "background", "text", "card", "border"])

export type ThemeColorField = typeof ThemeColorField.Type

/** The colours Auto ignores: they apply only to a forced Light or Dark page. */
export const THEME_OVERRIDE_FIELDS = ["background", "text", "card", "border"] as const

export const ThemeForm = Schema.Struct({
	preset: StatusPageThemePreset,
	appearance: StatusPageThemeAppearance,
	accent: Schema.String,
	background: Schema.String,
	text: Schema.String,
	card: Schema.String,
	border: Schema.String,
	radius: StatusPageThemeRadius,
	font: StatusPageThemeFont,
})

export type ThemeForm = typeof ThemeForm.Type

export const SettingsForm = Schema.Struct({
	name: Schema.String,
	slug: Schema.String,
	description: Schema.String,
	websiteUrl: Schema.String,
	privacyUrl: Schema.String,
	termsUrl: Schema.String,
	supportUrl: Schema.String,
	logoUrl: Schema.String,
	logoDarkUrl: Schema.String,
	faviconUrl: Schema.String,
	showPoweredBy: Schema.Boolean,
	autoIncidents: StatusPageAutoIncidents,
	/** Blank text is the default wording; the delay is whole minutes, as a select's value. */
	autoIncidentTitle: Schema.String,
	autoIncidentMessage: Schema.String,
	autoIncidentImpact: StatusPageIncidentImpact,
	autoIncidentDelay: Schema.String,
	theme: ThemeForm,
})

export type SettingsForm = typeof SettingsForm.Type

export const themeFormOf = (theme: StatusPageTheme): ThemeForm => ({
	...theme,
	accent: theme.accent ?? "",
	background: theme.background ?? "",
	text: theme.text ?? "",
	card: theme.card ?? "",
	border: theme.border ?? "",
})

export const settingsFormOf = (page: V2StatusPage): SettingsForm => ({
	name: page.name,
	slug: page.slug,
	description: page.description ?? "",
	websiteUrl: page.website_url ?? "",
	privacyUrl: page.privacy_url ?? "",
	termsUrl: page.terms_url ?? "",
	supportUrl: page.support_url ?? "",
	logoUrl: page.logo_url ?? "",
	logoDarkUrl: page.logo_dark_url ?? "",
	faviconUrl: page.favicon_url ?? "",
	showPoweredBy: page.show_powered_by,
	autoIncidents: page.auto_incidents,
	autoIncidentTitle: page.auto_incident_template.title ?? "",
	autoIncidentMessage: page.auto_incident_template.message ?? "",
	autoIncidentImpact: page.auto_incident_template.impact,
	autoIncidentDelay: String(page.auto_incident_template.delay_minutes),
	theme: themeFormOf(page.theme),
})

const normalizedColor = (value: string): string => Str.toLowerCase(Str.trim(value))

/** The theme as the API stores it: blank colours null, the rest trimmed and lower-cased. */
export const themeOf = (form: ThemeForm): StatusPageTheme => ({
	...form,
	accent: orNull(normalizedColor(form.accent)),
	background: orNull(normalizedColor(form.background)),
	text: orNull(normalizedColor(form.text)),
	card: orNull(normalizedColor(form.card)),
	border: orNull(normalizedColor(form.border)),
})

/** The values the API stores: trimmed, the colours lower-cased, as `settingsPayload` sends them. */
const normalizedSettings = (form: SettingsForm): SettingsForm => ({
	...form,
	name: Str.trim(form.name),
	description: Str.trim(form.description),
	websiteUrl: Str.trim(form.websiteUrl),
	privacyUrl: Str.trim(form.privacyUrl),
	termsUrl: Str.trim(form.termsUrl),
	supportUrl: Str.trim(form.supportUrl),
	logoUrl: Str.trim(form.logoUrl),
	logoDarkUrl: Str.trim(form.logoDarkUrl),
	faviconUrl: Str.trim(form.faviconUrl),
	autoIncidentTitle: Str.trim(form.autoIncidentTitle),
	autoIncidentMessage: Str.trim(form.autoIncidentMessage),
	theme: themeFormOf(themeOf(form.theme)),
})

/** Same once normalized, so a saved draft whose input differed only in case or spaces settles. */
export const isSameSettings = (left: SettingsForm, right: SettingsForm): boolean =>
	sameNormalized(normalizedSettings(left), normalizedSettings(right))

const sameNormalized = (a: SettingsForm, b: SettingsForm): boolean =>
	a.name === b.name &&
	a.slug === b.slug &&
	a.description === b.description &&
	a.websiteUrl === b.websiteUrl &&
	a.privacyUrl === b.privacyUrl &&
	a.termsUrl === b.termsUrl &&
	a.supportUrl === b.supportUrl &&
	a.logoUrl === b.logoUrl &&
	a.logoDarkUrl === b.logoDarkUrl &&
	a.faviconUrl === b.faviconUrl &&
	a.showPoweredBy === b.showPoweredBy &&
	a.autoIncidents === b.autoIncidents &&
	a.autoIncidentTitle === b.autoIncidentTitle &&
	a.autoIncidentMessage === b.autoIncidentMessage &&
	a.autoIncidentImpact === b.autoIncidentImpact &&
	a.autoIncidentDelay === b.autoIncidentDelay &&
	sameTheme(a.theme, b.theme)

const sameTheme = (a: ThemeForm, b: ThemeForm): boolean =>
	a.preset === b.preset &&
	a.appearance === b.appearance &&
	a.accent === b.accent &&
	a.background === b.background &&
	a.text === b.text &&
	a.card === b.card &&
	a.border === b.border &&
	a.radius === b.radius &&
	a.font === b.font

/** The service's rule: a URL `URL` can parse, over https. Checked here so Save never sends what it refuses. */
export const httpsIssue = (value: string): string | null => {
	const url = Str.trim(value)
	if (url === "") return null
	if (url.length > STATUS_PAGE_MAX_URL_LENGTH)
		return `Keep it under ${STATUS_PAGE_MAX_URL_LENGTH} characters.`
	if (!URL.canParse(url)) return "Use a valid URL, like https://acme.example."
	return new URL(url).protocol === "https:" ? null : "Use an https URL."
}

/** An upload is checked on read (`imageUploadIssue`); a typed value must be an https URL. */
const imageIssue = (value: string): string | null =>
	isStatusPageImageDataUrl(Str.trim(value)) ? null : httpsIssue(value)

/** Why a picked file cannot be a logo or favicon, or `null`: the API's type and size rule. */
export const imageUploadIssue = (file: { readonly type: string; readonly size: number }): string | null =>
	!Arr.some(STATUS_PAGE_IMAGE_TYPES, (type) => type === file.type)
		? "Use a PNG, JPEG, WebP, GIF, SVG or ICO image."
		: file.size > STATUS_PAGE_MAX_IMAGE_BYTES
			? `Keep the image under ${Num.divideUnsafe(STATUS_PAGE_MAX_IMAGE_BYTES, 1024)} KB.`
			: null

/** Each field's problem, or `null`: the API refuses the same values. */
export const settingsIssues = (form: SettingsForm): Readonly<Record<SettingsTextField, string | null>> => ({
	name: Str.trim(form.name) === "" ? "Add a name." : null,
	slug: slugIssue(form.slug),
	description: null,
	websiteUrl: httpsIssue(form.websiteUrl),
	privacyUrl: httpsIssue(form.privacyUrl),
	termsUrl: httpsIssue(form.termsUrl),
	supportUrl: httpsIssue(form.supportUrl),
	logoUrl: imageIssue(form.logoUrl),
	logoDarkUrl: imageIssue(form.logoDarkUrl),
	faviconUrl: imageIssue(form.faviconUrl),
	autoIncidents: null,
	autoIncidentTitle:
		Str.trim(form.autoIncidentTitle).length > STATUS_PAGE_AUTO_INCIDENT_TITLE_MAX
			? `Keep it under ${STATUS_PAGE_AUTO_INCIDENT_TITLE_MAX} characters.`
			: null,
	autoIncidentMessage: updateBodyLengthIssue(form.autoIncidentMessage),
	autoIncidentImpact: null,
	autoIncidentDelay: null,
})

const colorIssue = (value: string): string | null =>
	Str.trim(value) === "" || STATUS_PAGE_HEX_COLOR_PATTERN.test(Str.trim(value))
		? null
		: "Use a hex color like #1a2b3c."

/** Each colour input's problem, or `null`. */
export const themeColorIssues = (theme: ThemeForm): Readonly<Record<ThemeColorField, string | null>> => ({
	accent: colorIssue(theme.accent),
	background: colorIssue(theme.background),
	text: colorIssue(theme.text),
	card: colorIssue(theme.card),
	border: colorIssue(theme.border),
})

/** Unreadable text, as the API would refuse it; checked once every colour is a valid hex. */
export const themeContrastOf = (theme: ThemeForm): string | null =>
	Arr.some(Rec.values(themeColorIssues(theme)), (issue) => issue !== null)
		? null
		: themeContrastIssue(themeOf(theme))

const hasFieldIssues = (form: SettingsForm, onAppearanceTab: boolean): boolean =>
	Arr.some(
		Rec.toEntries(settingsIssues(form)),
		([field, issue]) => issue !== null && isAppearanceField(field) === onAppearanceTab,
	)

/** A problem in the page fields, which the Settings tab shows. */
export const hasPageFieldIssues = (form: SettingsForm): boolean => hasFieldIssues(form, false)

/** A problem in the branding or colours, which the Appearance tab shows. */
export const hasAppearanceIssues = (form: SettingsForm): boolean =>
	hasFieldIssues(form, true) ||
	Arr.some(Rec.values(themeColorIssues(form.theme)), (issue) => issue !== null) ||
	themeContrastOf(form.theme) !== null

export const hasSettingsIssues = (form: SettingsForm): boolean =>
	hasPageFieldIssues(form) || hasAppearanceIssues(form)

export const settingsPayload = (form: SettingsForm): V2StatusPageUpdateParams => ({
	name: Str.trim(form.name),
	slug: form.slug,
	description: orNull(form.description),
	website_url: orNull(form.websiteUrl),
	privacy_url: orNull(form.privacyUrl),
	terms_url: orNull(form.termsUrl),
	support_url: orNull(form.supportUrl),
	logo_url: orNull(form.logoUrl),
	logo_dark_url: orNull(form.logoDarkUrl),
	favicon_url: orNull(form.faviconUrl),
	theme: themeOf(form.theme),
	show_powered_by: form.showPoweredBy,
	auto_incidents: form.autoIncidents,
	auto_incident_template: {
		title: orNull(form.autoIncidentTitle),
		message: orNull(form.autoIncidentMessage),
		impact: form.autoIncidentImpact,
		delay_minutes: Number(form.autoIncidentDelay),
	},
})
