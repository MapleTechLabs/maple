import type {
	StatusPageComponentRow,
	StatusPageIncidentRow,
	StatusPageIncidentUpdateRow,
	StatusPageRow,
} from "@maple/db/tables"
import {
	StatusPageComponentNotFoundError,
	StatusPageIncidentNotFoundError,
	StatusPageNotFoundError,
	StatusPagePersistenceError,
	StatusPageSlugTakenError,
	StatusPageValidationError,
	type StatusPageComponentRecord,
	type StatusPageIncidentUpdateRecord,
	type StatusPageRecord,
} from "@maple/domain/http"
import {
	MAX_STATUS_PAGE_COMPONENTS,
	StatusPageComponentPublicId,
	type StatusPageConfig,
} from "@maple/domain/http/v2"
import type {
	StatusPageComponentId,
	StatusPageId,
	StatusPageIncidentId,
	StatusPageIncidentKind,
	StatusPageIncidentStatus,
} from "@maple/primitives"
import {
	STATUS_PAGE_HEX_COLOR_PATTERN,
	StatusPageSlug,
	type StatusPageTheme,
	themeContrastIssue,
	statusFitsKind,
	STATUS_PAGE_MAX_URL_LENGTH,
	STATUS_PAGE_MAX_IMAGE_BYTES,
	STATUS_PAGE_TITLE_MAX_LENGTH,
	STATUS_PAGE_UPDATE_MAX_LENGTH,
	isStatusPageImageDataUrl,
	isResolvedStatus as isClosedStatus,
} from "@maple/domain/status-page"
import { Effect, Number as Num, Schema, String as Str } from "effect"

export type PageError = StatusPageNotFoundError | StatusPagePersistenceError
export type PageWriteError = PageError | StatusPageValidationError
export type ComponentError = PageWriteError | StatusPageComponentNotFoundError
export type IncidentError = PageWriteError | StatusPageIncidentNotFoundError

const MAX_TEXT_LENGTH = 2000
const UPDATE_MAX_LENGTH_LABEL = STATUS_PAGE_UPDATE_MAX_LENGTH.toLocaleString("en-US")

export const toPersistenceError = (error: unknown) =>
	new StatusPagePersistenceError({
		message: error instanceof Error ? error.message : "Status page persistence failed",
		cause: error,
	})

export const invalid = (message: string) => new StatusPageValidationError({ message })

export const pageNotFound = (pageId: StatusPageId) =>
	new StatusPageNotFoundError({ pageId, message: "Status page not found" })

export const componentNotFound = (componentId: StatusPageComponentId) =>
	new StatusPageComponentNotFoundError({ componentId, message: "Status page component not found" })

export const incidentNotFound = (incidentId: StatusPageIncidentId) =>
	new StatusPageIncidentNotFoundError({ incidentId, message: "Status page incident not found" })

export const slugTaken = (slug: string) =>
	new StatusPageSlugTakenError({
		slug,
		message: `This organization already has a status page at '${slug}'`,
	})

export const tooManyComponents = () =>
	invalid(`A status page can have at most ${MAX_STATUS_PAGE_COMPONENTS} components`)

const isValidSlug = Schema.is(StatusPageSlug)

export const encodeComponentId = Schema.encodeSync(StatusPageComponentPublicId)

export const validateName = (raw: string, what: string) => {
	const name = Str.trim(raw)
	if (name.length === 0) return Effect.fail(invalid(`${what} is required`))
	if (name.length > STATUS_PAGE_TITLE_MAX_LENGTH)
		return Effect.fail(invalid(`${what} must be at most ${STATUS_PAGE_TITLE_MAX_LENGTH} characters`))
	return Effect.succeed(name)
}

/** Optional free text: blank becomes null. */
export const validateText = (raw: string | null, what: string) => {
	const text = raw === null ? "" : Str.trim(raw)
	if (text.length > MAX_TEXT_LENGTH)
		return Effect.fail(invalid(`${what} must be at most ${MAX_TEXT_LENGTH} characters`))
	return Effect.succeed(text.length === 0 ? null : text)
}

export const validateSlug = (slug: string) =>
	isValidSlug(slug)
		? Effect.succeed(slug)
		: Effect.fail(
				invalid("Slug must be 3-48 lowercase letters, digits or inner hyphens (e.g. 'acme-status')"),
			)

export const validateHttpsUrl = (raw: string | null, what: string) => {
	const value = raw === null ? "" : Str.trim(raw)
	if (value.length === 0) return Effect.succeed(null)
	if (value.length > STATUS_PAGE_MAX_URL_LENGTH || !URL.canParse(value))
		return Effect.fail(invalid(`${what} must be a valid URL`))
	if (new URL(value).protocol !== "https:") return Effect.fail(invalid(`${what} must use https`))
	return Effect.succeed(value)
}

/** An https URL, or an uploaded image (a base64 `data:` image URL within the size cap). */
export const validateImage = (raw: string | null, what: string) => {
	const value = raw === null ? "" : Str.trim(raw)
	if (Str.startsWith("data:")(value))
		return isStatusPageImageDataUrl(value)
			? Effect.succeed(value)
			: Effect.fail(
					invalid(
						`${what} must be a PNG, JPEG, WebP, GIF, SVG or ICO image of at most ${Num.divideUnsafe(STATUS_PAGE_MAX_IMAGE_BYTES, 1024)} KB`,
					),
				)
	return validateHttpsUrl(raw, what)
}

/** Blank is no colour; anything else must be `#rrggbb`, stored lower-cased. */
const validateHex = (raw: string | null, what: string) => {
	const value = raw === null ? "" : Str.trim(raw)
	if (value.length === 0) return Effect.succeed(null)
	return STATUS_PAGE_HEX_COLOR_PATTERN.test(value)
		? Effect.succeed(Str.toLowerCase(value))
		: Effect.fail(invalid(`${what} must be a hex color like #1a2b3c`))
}

/** Hex colours normalized, and refused when the text would be hard to read. */
export const validateTheme = Effect.fnUntraced(function* (theme: StatusPageTheme) {
	const normalized: StatusPageTheme = {
		...theme,
		accent: yield* validateHex(theme.accent, "Accent color"),
		background: yield* validateHex(theme.background, "Background color"),
		text: yield* validateHex(theme.text, "Text color"),
		card: yield* validateHex(theme.card, "Card color"),
		border: yield* validateHex(theme.border, "Border color"),
	}
	const issue = themeContrastIssue(normalized)
	if (issue !== null) return yield* invalid(issue)
	return normalized
})

export const validateStatusForKind = (kind: StatusPageIncidentKind, status: StatusPageIncidentStatus) => {
	return statusFitsKind(kind, status)
		? Effect.void
		: Effect.fail(
				invalid(
					`Status '${status}' does not apply to ${kind === "maintenance" ? "maintenance" : "an incident"}`,
				),
			)
}

export const validateWindow = (
	kind: StatusPageIncidentKind,
	scheduledStart: number | null,
	scheduledEnd: number | null,
) => {
	if (kind === "incident") {
		return scheduledStart === null && scheduledEnd === null
			? Effect.void
			: Effect.fail(invalid("Only maintenance has a scheduled window"))
	}
	if (scheduledStart === null || scheduledEnd === null)
		return Effect.fail(invalid("Maintenance needs a scheduled start and end"))
	return scheduledEnd > scheduledStart
		? Effect.void
		: Effect.fail(invalid("Maintenance must end after it starts"))
}

/**
 * Open maintenance takes its status from its window as it is created, whatever the caller sent:
 * scheduled before its start, in progress once it has come. One that already ended is refused, so
 * the sweep never announces a start and an end at once; completed maintenance is a record of the
 * past and keeps its status.
 */
export const openMaintenanceStatus = (
	kind: StatusPageIncidentKind,
	status: StatusPageIncidentStatus,
	scheduledStart: number | null,
	scheduledEnd: number | null,
	now: number,
) => {
	if (kind !== "maintenance" || status === "completed" || scheduledStart === null || scheduledEnd === null)
		return Effect.succeed(status)
	if (scheduledEnd <= now)
		return Effect.fail(invalid("Maintenance must end in the future; record finished work as completed"))
	return Effect.succeed<StatusPageIncidentStatus>(scheduledStart > now ? "scheduled" : "in_progress")
}

export const validateAutoComplete = (kind: StatusPageIncidentKind) =>
	kind === "maintenance" ? Effect.void : Effect.fail(invalid("Only maintenance completes on its own"))

/**
 * A window edit on maintenance: completed keeps its window, an open one must end in the future, a
 * scheduled one cannot start in the past and one in progress cannot start in the future.
 */
export const validateWindowEdit = (
	current: StatusPageIncidentRow,
	scheduledStart: number,
	scheduledEnd: number,
	now: number,
) => {
	if (isClosedStatus(current.status)) return Effect.fail(invalid("Completed maintenance keeps its window"))
	if (scheduledEnd <= now)
		return Effect.fail(invalid("Maintenance must end in the future; complete it to end it now"))
	if (current.status === "scheduled" && scheduledStart !== current.scheduledStart && scheduledStart < now)
		return Effect.fail(
			invalid("Scheduled maintenance can't start in the past; post In progress to start it now"),
		)
	if (current.status === "in_progress" && scheduledStart !== current.scheduledStart && scheduledStart > now)
		return Effect.fail(
			invalid("Maintenance in progress has started; its start can't move into the future"),
		)
	return Effect.void
}

export const validateStartedAt = (kind: StatusPageIncidentKind, startedAt: number, now: number) => {
	if (kind === "maintenance")
		return Effect.fail(invalid("Maintenance starts at its scheduled start; change its window instead"))
	return startedAt > now ? Effect.fail(invalid("An incident can't start in the future")) : Effect.void
}

export const validateResolvedAt = (resolvedAt: number, startedAt: number, now: number) => {
	if (resolvedAt > now) return Effect.fail(invalid("It can't end in the future"))
	return resolvedAt < startedAt ? Effect.fail(invalid("It can't end before it started")) : Effect.void
}

export const validateUpdateBody = (raw: string) => {
	const body = Str.trim(raw)
	if (body.length === 0) return Effect.fail(invalid("An update needs a message"))
	if (body.length > STATUS_PAGE_UPDATE_MAX_LENGTH)
		return Effect.fail(invalid(`An update must be at most ${UPDATE_MAX_LENGTH_LABEL} characters`))
	return Effect.succeed(body)
}

/** One config component, validated and with its defaults, before any id is checked. */
export const validateConfigComponent = Effect.fnUntraced(function* (
	component: StatusPageConfig["components"][number],
	index: number,
) {
	const at = `components[${index}]`
	return {
		id: component.id ?? null,
		name: yield* validateName(component.name, `${at}.name`),
		description: yield* validateText(component.description ?? null, `${at}.description`),
		groupName: yield* validateText(component.group ?? null, `${at}.group`),
		monitorId: component.monitor_id ?? null,
		manualStatus: component.manual_status ?? null,
		showUptime: component.show_uptime ?? true,
	}
})

export const toPageRecord = (row: StatusPageRow): StatusPageRecord => ({
	id: row.id,
	orgId: row.orgId,
	name: row.name,
	slug: row.slug,
	description: row.description,
	websiteUrl: row.websiteUrl,
	logoUrl: row.logoUrl,
	logoDarkUrl: row.logoDarkUrl,
	faviconUrl: row.faviconUrl,
	supportUrl: row.supportUrl,
	privacyUrl: row.privacyUrl,
	termsUrl: row.termsUrl,
	theme: row.theme,
	showPoweredBy: row.showPoweredBy,
	autoIncidents: row.autoIncidents,
	autoIncidentTemplate: row.autoIncidentTemplate,
	breakGlassTokenSuffix: row.breakGlassTokenSuffix,
	visibility: row.visibility,
	hasPassword: row.passwordHash !== null,
	draft: row.draft,
	revision: row.revision,
	publishedRevision: row.publishedRevision,
	publishedAt: row.publishedAt,
	lastPublishError: row.lastPublishError,
	createdBy: row.createdBy,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
})

export const toComponentRecord = (row: StatusPageComponentRow): StatusPageComponentRecord => ({
	id: row.id,
	pageId: row.pageId,
	name: row.name,
	description: row.description,
	groupName: row.groupName,
	position: row.position,
	monitorId: row.monitorId,
	manualStatus: row.manualStatus,
	showUptime: row.showUptime,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
})

export const toUpdateRecord = (row: StatusPageIncidentUpdateRow): StatusPageIncidentUpdateRecord => ({
	id: row.id,
	status: row.status,
	body: row.body,
	source: row.source,
	createdBy: row.createdBy,
	createdAt: row.createdAt,
})
