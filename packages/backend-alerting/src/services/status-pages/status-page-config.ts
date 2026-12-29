import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import {
	StatusPageComponents,
	StatusPages,
	type StatusPageComponentRow,
	type StatusPageRow,
} from "@maple/db/tables"
import {
	StatusPageConflictError,
	StatusPageNotFoundError,
	StatusPagePersistenceError,
	StatusPageSlugTakenError,
	StatusPageValidationError,
} from "@maple/domain/http"
import {
	diffStatusPageConfig,
	hasStatusPageConfigChanges,
	MAX_STATUS_PAGE_COMPONENTS,
	normalizeStatusPageConfig,
	statusPageConfigVersion,
	type StatusPageConfig,
	type StatusPageConfigChangeSet,
} from "@maple/domain/http/v2"
import {
	StatusPageComponentId,
	type OrgId,
	type StatusPageId,
	type StatusPageVisibility,
	type UserId,
} from "@maple/primitives"
import { Array as Arr, Clock, Effect, Option } from "effect"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import { keepComponentHistory } from "./component-history"
import { ensureMonitorsInOrg } from "./monitors"
import { bumpPage, queueSlugRemoval } from "./outbox"
import { selectComponents } from "./status-page-components"
import {
	encodeComponentId,
	invalid,
	tooManyComponents,
	validateConfigComponent,
	validateHttpsUrl,
	validateImage,
	validateName,
	validateSlug,
	validateText,
	validateTheme,
} from "./status-page-validation"

/** The page before and after the write, and what changed, all read under the page lock. */
export interface AppliedStatusPageConfig {
	readonly previous: StatusPageConfig
	readonly config: StatusPageConfig
	readonly changes: StatusPageConfigChangeSet
}

const contentOf = (
	page: StatusPageRow,
	components: ReadonlyArray<StatusPageComponentRow>,
): StatusPageConfig => ({
	name: page.name,
	slug: page.slug,
	description: page.description,
	website_url: page.websiteUrl,
	logo_url: page.logoUrl,
	logo_dark_url: page.logoDarkUrl,
	favicon_url: page.faviconUrl,
	support_url: page.supportUrl,
	privacy_url: page.privacyUrl,
	terms_url: page.termsUrl,
	show_powered_by: page.showPoweredBy,
	auto_incidents: page.autoIncidents,
	auto_incident_template: page.autoIncidentTemplate,
	visibility: page.visibility,
	theme: page.theme,
	components: Arr.map(components, (component) => ({
		id: component.id,
		name: component.name,
		description: component.description,
		group: component.groupName,
		monitor_id: component.monitorId,
		manual_status: component.manualStatus,
		show_uptime: component.showUptime,
	})),
})

/** The page's config as a read returns it, tagged with its content version. */
const toConfig = (
	page: StatusPageRow,
	components: ReadonlyArray<StatusPageComponentRow>,
): StatusPageConfig => {
	const content = contentOf(page, components)
	return { version: statusPageConfigVersion(content), ...content }
}

export interface ConfigManagementDeps {
	readonly dbExecute: ReturnType<typeof makeDbExecute<StatusPagePersistenceError>>
	readonly dbExecuteSlug: (
		slug: string,
	) => ReturnType<typeof makeDbExecute<StatusPagePersistenceError | StatusPageSlugTakenError>>
	readonly findPage: (
		db: MapleDb,
		orgId: OrgId,
		pageId: StatusPageId,
		options?: { readonly lock: boolean },
	) => Effect.Effect<StatusPageRow, StatusPageNotFoundError | MapleDbError>
	readonly lockPage: (
		db: MapleDb,
		orgId: OrgId,
		pageId: StatusPageId,
	) => Effect.Effect<StatusPageRow, StatusPageNotFoundError | MapleDbError>
	readonly ensureVisibilityAllowed: (
		db: MapleDb,
		page: StatusPageRow,
		visibility: StatusPageVisibility,
	) => Effect.Effect<void, StatusPageValidationError | MapleDbError>
	readonly ensureSlugFree: (
		db: MapleDb,
		orgId: OrgId,
		slug: string,
		exceptPageId: StatusPageId | null,
	) => Effect.Effect<void, StatusPageSlugTakenError | MapleDbError>
}

export const makeConfigManagement = ({
	dbExecute,
	dbExecuteSlug,
	findPage,
	lockPage,
	ensureVisibilityAllowed,
	ensureSlugFree,
}: ConfigManagementDeps) => {
	const getConfig = Effect.fn("StatusPagesService.getConfig")(function* (
		orgId: OrgId,
		pageId: StatusPageId,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
		return yield* dbExecute((db) =>
			Effect.gen(function* () {
				const page = yield* findPage(db, orgId, pageId)
				const pageComponents = yield* selectComponents(db, orgId, pageId)
				return toConfig(page, pageComponents)
			}),
		)
	})

	const applyConfig = Effect.fn("StatusPagesService.applyConfig")(function* (
		orgId: OrgId,
		pageId: StatusPageId,
		config: StatusPageConfig,
		actor: UserId,
		options?: { readonly ifVersion?: string | undefined },
	) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.status_page.id": pageId,
			"maple.status_page.actor": actor,
			"maple.status_page.config_components": config.components.length,
		})
		const input = normalizeStatusPageConfig(config)
		if (input.components.length > MAX_STATUS_PAGE_COMPONENTS) return yield* tooManyComponents()
		const name = yield* validateName(input.name, "Name")
		const slug = yield* validateSlug(input.slug)
		const description = yield* validateText(input.description, "Description")
		const websiteUrl = yield* validateHttpsUrl(input.website_url, "Website URL")
		const logoUrl = yield* validateImage(input.logo_url, "Logo URL")
		const logoDarkUrl = yield* validateImage(input.logo_dark_url, "Dark mode logo URL")
		const faviconUrl = yield* validateImage(input.favicon_url, "Favicon URL")
		const supportUrl = yield* validateHttpsUrl(input.support_url, "Support URL")
		const privacyUrl = yield* validateHttpsUrl(input.privacy_url, "Privacy policy URL")
		const termsUrl = yield* validateHttpsUrl(input.terms_url, "Terms of service URL")
		const theme = yield* validateTheme(input.theme)
		const components = yield* Effect.forEach(input.components, validateConfigComponent)
		const listedIds = Arr.flatMap(components, (component) =>
			component.id === null ? [] : [component.id],
		)
		const duplicate = Option.getOrUndefined(
			Arr.findFirst(listedIds, (id, index) => listedIds.indexOf(id) !== index),
		)
		if (duplicate !== undefined)
			return yield* invalid(`Component ${encodeComponentId(duplicate)} is listed more than once`)
		const monitorIds = [
			...new Set(Arr.flatMap(components, (c) => (c.monitorId === null ? [] : [c.monitorId]))),
		]
		// The document as it will be stored; new components have no id yet. Visibility and the
		// automatic incident template are filled in under the lock: omitted, the page keeps its own.
		const document: Omit<StatusPageConfig, "visibility" | "auto_incident_template"> = {
			name,
			slug,
			description,
			website_url: websiteUrl,
			logo_url: logoUrl,
			logo_dark_url: logoDarkUrl,
			favicon_url: faviconUrl,
			support_url: supportUrl,
			privacy_url: privacyUrl,
			terms_url: termsUrl,
			show_powered_by: input.show_powered_by,
			auto_incidents: input.auto_incidents,
			theme,
			components: Arr.map(components, (component) => ({
				...(component.id === null ? undefined : { id: component.id }),
				name: component.name,
				description: component.description,
				group: component.groupName,
				monitor_id: component.monitorId,
				manual_status: component.manualStatus,
				show_uptime: component.showUptime,
			})),
		}
		const ifVersion = options?.ifVersion
		const now = yield* Clock.currentTimeMillis
		return yield* dbExecuteSlug(slug)((db) =>
			db.transaction(
				Effect.gen(function* () {
					// Locked before the components are read, so the change set below is the write's.
					const current = yield* lockPage(db, orgId, pageId)
					const existing = yield* selectComponents(db, orgId, pageId)
					const previous = toConfig(current, existing)
					const version = statusPageConfigVersion(previous)
					// The content's version, not the page revision: status flips and publishes leave it.
					if (ifVersion !== undefined && ifVersion !== version)
						return yield* new StatusPageConflictError({
							pageId,
							version,
							message:
								"The page's config changed since it was read. Read the config again and redo the edit on it.",
						})
					const visibility = config.visibility ?? current.visibility
					yield* ensureVisibilityAllowed(db, current, visibility)
					const autoIncidentTemplate =
						config.auto_incident_template === undefined
							? current.autoIncidentTemplate
							: input.auto_incident_template
					const written: StatusPageConfig = {
						...document,
						visibility,
						auto_incident_template: autoIncidentTemplate,
					}
					const byId = new Map(Arr.map(existing, (row) => [row.id, row]))
					const foreign = Option.getOrUndefined(Arr.findFirst(listedIds, (id) => !byId.has(id)))
					if (foreign !== undefined)
						return yield* invalid(`Component ${encodeComponentId(foreign)} is not on this page`)
					yield* ensureMonitorsInOrg(db, orgId, monitorIds)
					yield* ensureSlugFree(db, orgId, slug, pageId)
					const { fields, created, updated, deleted, reordered } = diffStatusPageConfig(
						previous,
						written,
					)
					// The old slug route stays at the edge until the publisher drains this.
					if (slug !== current.slug) yield* queueSlugRemoval(db, orgId, pageId, current.slug)
					yield* db.run(
						PG.update(StatusPages)
							.set({
								name,
								slug,
								...(slug !== current.slug ? { legacySlugRoute: false } : undefined),
								description,
								websiteUrl,
								logoUrl,
								logoDarkUrl,
								faviconUrl,
								supportUrl,
								privacyUrl,
								termsUrl,
								theme,
								showPoweredBy: input.show_powered_by,
								autoIncidents: input.auto_incidents,
								autoIncidentTemplate,
								visibility,
								updatedAt: now,
							})
							.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)]),
					)
					const listed = new Set(listedIds)
					const [firstRemoved, ...restRemoved] = Arr.map(
						Arr.filter(existing, (row) => !listed.has(row.id)),
						(row) => row.id,
					)
					if (firstRemoved !== undefined)
						yield* db.run(
							PG.deleteFrom(StatusPageComponents).where(($) => [
								$.orgId.eq(orgId),
								$.pageId.eq(pageId),
								$.id.in_(firstRemoved, ...restRemoved),
							]),
						)
					yield* Effect.forEach(
						components,
						(component, position) => {
							const fields = {
								name: component.name,
								description: component.description,
								groupName: component.groupName,
								position,
								monitorId: component.monitorId,
								manualStatus: component.manualStatus,
								showUptime: component.showUptime,
							}
							const previous = component.id === null ? undefined : byId.get(component.id)
							if (previous === undefined)
								return db.run(
									PG.insertInto(StatusPageComponents).values({
										...fields,
										id: StatusPageComponentId.make(randomUUID()),
										orgId,
										pageId,
										createdAt: now,
										updatedAt: now,
									}),
								)
							const unchanged =
								previous.name === fields.name &&
								previous.description === fields.description &&
								previous.groupName === fields.groupName &&
								previous.position === fields.position &&
								previous.monitorId === fields.monitorId &&
								previous.manualStatus === fields.manualStatus &&
								previous.showUptime === fields.showUptime
							if (unchanged) return Effect.void
							const write = db.run(
								PG.update(StatusPageComponents)
									.set({ ...fields, updatedAt: now })
									.where(($) => [
										$.orgId.eq(orgId),
										$.pageId.eq(pageId),
										$.id.eq(previous.id),
									]),
							)
							return previous.monitorId === fields.monitorId
								? write
								: keepComponentHistory(db, orgId, { componentId: previous.id }, now).pipe(
										Effect.andThen(write),
									)
						},
						{ discard: true },
					)
					// A document that changes nothing leaves the revision alone, so nothing is republished.
					if (hasStatusPageConfigChanges({ fields, created, updated, deleted, reordered }))
						yield* bumpPage(db, orgId, pageId)
					const page = yield* findPage(db, orgId, pageId)
					const pageComponents = yield* selectComponents(db, orgId, pageId)
					return {
						previous,
						config: toConfig(page, pageComponents),
						changes: { fields, created, updated, deleted, reordered },
					}
				}),
			),
		)
	})

	return {
		getConfig,
		applyConfig,
	}
}
