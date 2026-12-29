import { randomBytes, randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	StatusPageComponents,
	StatusPageCustomDomains,
	StatusPages,
	type StatusPageRow,
} from "@maple/db/tables"
import {
	StatusPageConflictError,
	StatusPageIncidentNotFoundError,
	StatusPagePersistenceError,
	StatusPageSlugTakenError,
	StatusPageValidationError,
	type StatusPageComponentRecord,
	type StatusPageIncidentRecord,
	type StatusPageRecord,
} from "@maple/domain/http"
import {
	MAX_STATUS_PAGE_COMPONENTS,
	type StatusPageConfig,
	type StatusPageDraftComponent,
	normalizeAutoIncidentTemplate,
} from "@maple/domain/http/v2"
import {
	StatusPageComponentId,
	StatusPageId,
	type OrgId,
	type StatusPageAutoIncidents,
	type StatusPageIncidentId,
	type StatusPageVisibility,
	type UserId,
} from "@maple/primitives"
import {
	DEFAULT_STATUS_PAGE_THEME,
	STATUS_PAGE_BREAK_GLASS_PREFIX,
	type StatusPageTheme,
	sha256Base64Url,
	type StatusPageAutoIncidentTemplate,
} from "@maple/domain/status-page"
import {
	hashStatusPagePassword,
	STATUS_PAGE_PASSWORD_MAX_LENGTH,
	STATUS_PAGE_PASSWORD_MIN_LENGTH,
} from "@maple/domain/status-page-access"
import { Array as Arr, Clock, Context, Effect, Layer, String as Str, Option } from "effect"
import { Database, type DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { postgresSqlState } from "@maple/backend-platform/postgres-errors"
import { ensureMonitorsInOrg } from "./monitors"
import { bumpPage, queuePageRemoval, queueSlugRemoval } from "./outbox"
import {
	makeComponentManagement,
	type CreateStatusPageComponentInput,
	type UpdateStatusPageComponentInput,
} from "./status-page-components"
import { makeConfigManagement, type AppliedStatusPageConfig } from "./status-page-config"
import {
	makeIncidentManagement,
	type CreateStatusPageIncidentInput,
	type ListOrgStatusPageIncidentsOptions,
	type ListStatusPageIncidentsOptions,
	type PostStatusPageIncidentUpdateInput,
	type UpdateStatusPageIncidentInput,
} from "./status-page-incidents"
import {
	invalid,
	pageNotFound,
	slugTaken,
	toPageRecord,
	toPersistenceError,
	tooManyComponents,
	validateConfigComponent,
	validateHttpsUrl,
	validateImage,
	validateName,
	validateSlug,
	validateText,
	validateTheme,
	type ComponentError,
	type IncidentError,
	type PageError,
	type PageWriteError,
} from "./status-page-validation"

export type {
	AppliedStatusPageConfig,
	CreateStatusPageComponentInput,
	CreateStatusPageIncidentInput,
	ListOrgStatusPageIncidentsOptions,
	ListStatusPageIncidentsOptions,
	PostStatusPageIncidentUpdateInput,
	UpdateStatusPageComponentInput,
	UpdateStatusPageIncidentInput,
}

export interface CreateStatusPageInput {
	readonly name: string
	readonly slug: string
	readonly description?: string | null
	readonly websiteUrl?: string | null
	readonly logoUrl?: string | null
	readonly logoDarkUrl?: string | null
	readonly faviconUrl?: string | null
	readonly supportUrl?: string | null
	readonly privacyUrl?: string | null
	readonly termsUrl?: string | null
	readonly theme?: StatusPageTheme
	readonly showPoweredBy?: boolean
	readonly autoIncidents?: StatusPageAutoIncidents
	readonly autoIncidentTemplate?: Partial<StatusPageAutoIncidentTemplate>
	/** Written with the page in its transaction; list order is display order. */
	readonly components?: ReadonlyArray<StatusPageDraftComponent>
	/** A draft is not published until `makePublic`. */
	readonly draft?: boolean
	readonly createdBy: UserId
}

export interface UpdateStatusPageInput {
	readonly name?: string
	readonly slug?: string
	readonly description?: string | null
	readonly websiteUrl?: string | null
	readonly logoUrl?: string | null
	readonly logoDarkUrl?: string | null
	readonly faviconUrl?: string | null
	readonly supportUrl?: string | null
	readonly privacyUrl?: string | null
	readonly termsUrl?: string | null
	/** Merged onto the stored theme under the page's row lock, so concurrent partial edits both land. */
	readonly theme?: Partial<StatusPageTheme>
	readonly showPoweredBy?: boolean
	readonly autoIncidents?: StatusPageAutoIncidents
	/** Merged onto the stored template under the lock, as `theme` is. */
	readonly autoIncidentTemplate?: Partial<StatusPageAutoIncidentTemplate>
	readonly visibility?: StatusPageVisibility
}

export interface StatusPagesServiceApi {
	readonly list: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<StatusPageRecord>, StatusPagePersistenceError>
	readonly get: (orgId: OrgId, pageId: StatusPageId) => Effect.Effect<StatusPageRecord, PageError>
	readonly create: (
		orgId: OrgId,
		input: CreateStatusPageInput,
	) => Effect.Effect<
		StatusPageRecord,
		StatusPageValidationError | StatusPageSlugTakenError | StatusPagePersistenceError
	>
	readonly update: (
		orgId: OrgId,
		pageId: StatusPageId,
		patch: UpdateStatusPageInput,
	) => Effect.Effect<StatusPageRecord, PageWriteError | StatusPageSlugTakenError>
	readonly remove: (orgId: OrgId, pageId: StatusPageId) => Effect.Effect<StatusPageId, PageError>
	/** Clears `draft` so the publisher takes the page; a page already public is unchanged. */
	readonly makePublic: (orgId: OrgId, pageId: StatusPageId) => Effect.Effect<StatusPageRecord, PageError>
	/** Returns the new raw token; only its hash and last 6 characters are stored. */
	readonly rotateBreakGlassToken: (orgId: OrgId, pageId: StatusPageId) => Effect.Effect<string, PageError>
	readonly revokeBreakGlassToken: (orgId: OrgId, pageId: StatusPageId) => Effect.Effect<void, PageError>
	/** Stores only a slow hash; a new password signs every visitor out. */
	readonly setPassword: (
		orgId: OrgId,
		pageId: StatusPageId,
		password: string,
	) => Effect.Effect<StatusPageRecord, PageWriteError>
	/** Refused while the page is `password`: it would have nothing to check. */
	readonly removePassword: (
		orgId: OrgId,
		pageId: StatusPageId,
	) => Effect.Effect<StatusPageRecord, PageWriteError>
	readonly listComponents: (
		orgId: OrgId,
		pageId: StatusPageId,
	) => Effect.Effect<ReadonlyArray<StatusPageComponentRecord>, PageError>
	readonly createComponent: (
		orgId: OrgId,
		pageId: StatusPageId,
		input: CreateStatusPageComponentInput,
	) => Effect.Effect<StatusPageComponentRecord, PageWriteError>
	readonly updateComponent: (
		orgId: OrgId,
		componentId: StatusPageComponentId,
		patch: UpdateStatusPageComponentInput,
	) => Effect.Effect<StatusPageComponentRecord, ComponentError>
	readonly removeComponent: (
		orgId: OrgId,
		componentId: StatusPageComponentId,
	) => Effect.Effect<StatusPageComponentId, ComponentError>
	/** `componentIds` must list every component of the page once; position = index. */
	readonly reorderComponents: (
		orgId: OrgId,
		pageId: StatusPageId,
		componentIds: ReadonlyArray<StatusPageComponentId>,
	) => Effect.Effect<ReadonlyArray<StatusPageComponentRecord>, PageWriteError>
	readonly listIncidents: (
		orgId: OrgId,
		pageId: StatusPageId,
		options?: ListStatusPageIncidentsOptions,
	) => Effect.Effect<ReadonlyArray<StatusPageIncidentRecord>, PageError>
	readonly listOrgIncidents: (
		orgId: OrgId,
		options: ListOrgStatusPageIncidentsOptions,
	) => Effect.Effect<ReadonlyArray<StatusPageIncidentRecord>, PageError>
	readonly getIncident: (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
	) => Effect.Effect<StatusPageIncidentRecord, StatusPageIncidentNotFoundError | StatusPagePersistenceError>
	readonly createIncident: (
		orgId: OrgId,
		pageId: StatusPageId,
		input: CreateStatusPageIncidentInput,
	) => Effect.Effect<StatusPageIncidentRecord, PageWriteError>
	readonly postUpdate: (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
		input: PostStatusPageIncidentUpdateInput,
	) => Effect.Effect<StatusPageIncidentRecord, IncidentError>
	readonly updateIncident: (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
		patch: UpdateStatusPageIncidentInput,
	) => Effect.Effect<StatusPageIncidentRecord, IncidentError>
	readonly removeIncident: (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
	) => Effect.Effect<StatusPageIncidentId, IncidentError>
	/** The page's settings, theme and components as one document. */
	readonly getConfig: (orgId: OrgId, pageId: StatusPageId) => Effect.Effect<StatusPageConfig, PageError>
	/**
	 * Replaces the page with `config` in one transaction: all of it applies, or none of it. With
	 * `ifVersion`, a config edited since that version fails with a conflict and nothing is written.
	 */
	readonly applyConfig: (
		orgId: OrgId,
		pageId: StatusPageId,
		config: StatusPageConfig,
		actor: UserId,
		options?: { readonly ifVersion?: string | undefined },
	) => Effect.Effect<
		AppliedStatusPageConfig,
		PageWriteError | StatusPageSlugTakenError | StatusPageConflictError
	>
}

/** `lock` holds the row until commit, for a read-modify-write such as a partial theme merge. */
const findPage = (
	db: MapleDb,
	orgId: OrgId,
	pageId: StatusPageId,
	options: { readonly lock: boolean } = { lock: false },
) => {
	const query = PG.from(StatusPages)
		.select()
		.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)])
		.limit(1)
	return db
		.run(options.lock ? query.forUpdate() : query)
		.pipe(
			Effect.flatMap((rows) =>
				rows[0] === undefined ? Effect.fail(pageNotFound(pageId)) : Effect.succeed(rows[0]),
			),
		)
}

/**
 * The page row, locked until the transaction ends. Every component write takes it first, so an
 * apply and component edits on one page run one at a time.
 */
const lockPage = (db: MapleDb, orgId: OrgId, pageId: StatusPageId) =>
	db
		.run(
			PG.from(StatusPages)
				.select()
				.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)])
				.limit(1)
				.forUpdate(),
		)
		.pipe(
			Effect.flatMap((rows) =>
				rows[0] === undefined ? Effect.fail(pageNotFound(pageId)) : Effect.succeed(rows[0]),
			),
		)

/**
 * A password page needs a password to check, and an internal page cannot keep a custom domain:
 * it is served on no address, so the domain would point at nothing.
 */
const ensureVisibilityAllowed = Effect.fnUntraced(function* (
	db: MapleDb,
	page: StatusPageRow,
	visibility: StatusPageVisibility,
) {
	if (visibility === page.visibility) return
	if (visibility === "password" && page.passwordHash === null)
		return yield* invalid("Set a page password before making the page password-protected")
	if (visibility !== "internal") return
	const domains = yield* db.run(
		PG.from(StatusPageCustomDomains)
			.select("hostname")
			.where(($) => [$.orgId.eq(page.orgId), $.pageId.eq(page.id)])
			.limit(1),
	)
	if (domains.length > 0)
		return yield* invalid(
			"Remove the custom domain before making the page internal: an internal page is served on no address",
		)
})

/**
 * Slugs are unique per org: the hosted address `/s/<org key>/<slug>` carries the org. A slug a
 * page still holds at the bare `/s/<slug>` (`legacy_slug_route`) is taken in every org, so no
 * other org's page can ever be routed at that old link.
 */
const ensureSlugFree = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	slug: string,
	exceptPageId: StatusPageId | null,
) {
	const rows = yield* db.run(
		PG.from(StatusPages)
			.select("id")
			.where(($) => [
				PG.or($.orgId.eq(orgId), $.legacySlugRoute.eq(true)),
				$.slug.eq(slug),
				exceptPageId === null ? undefined : $.id.neq(exceptPageId),
			])
			.limit(1)
			.crossTenant(),
	)
	if (rows.length > 0) return yield* slugTaken(slug)
})

const newBreakGlassToken = () => `${STATUS_PAGE_BREAK_GLASS_PREFIX}${randomBytes(32).toString("base64url")}`

export class StatusPagesService extends Context.Service<StatusPagesService, StatusPagesServiceApi>()(
	"@maple/backend/services/status-pages/StatusPagesService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "StatusPagesService", toPersistenceError)
			// A slug race that slips past the in-transaction check lands on the unique index.
			const dbExecuteSlug = (slug: string) =>
				makeDbExecute(database, "StatusPagesService", (error: DatabaseError) =>
					postgresSqlState(error) === "23505" ? slugTaken(slug) : toPersistenceError(error),
				)

			const requirePage = (orgId: OrgId, pageId: StatusPageId) =>
				dbExecute((db) => findPage(db, orgId, pageId)).pipe(Effect.map(toPageRecord))

			const list = Effect.fn("StatusPagesService.list")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(StatusPages)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["createdAt", "asc"], ["id", "asc"]),
					),
				)
				return Arr.map(rows, toPageRecord)
			})

			const get = Effect.fn("StatusPagesService.get")(function* (orgId: OrgId, pageId: StatusPageId) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				return yield* requirePage(orgId, pageId)
			})

			const create = Effect.fn("StatusPagesService.create")(function* (
				orgId: OrgId,
				input: CreateStatusPageInput,
			) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const name = yield* validateName(input.name, "Name")
				const slug = yield* validateSlug(input.slug)
				const description = yield* validateText(input.description ?? null, "Description")
				const websiteUrl = yield* validateHttpsUrl(input.websiteUrl ?? null, "Website URL")
				const logoUrl = yield* validateImage(input.logoUrl ?? null, "Logo URL")
				const logoDarkUrl = yield* validateImage(input.logoDarkUrl ?? null, "Dark mode logo URL")
				const faviconUrl = yield* validateImage(input.faviconUrl ?? null, "Favicon URL")
				const supportUrl = yield* validateHttpsUrl(input.supportUrl ?? null, "Support URL")
				const privacyUrl = yield* validateHttpsUrl(input.privacyUrl ?? null, "Privacy policy URL")
				const termsUrl = yield* validateHttpsUrl(input.termsUrl ?? null, "Terms of service URL")
				const theme = yield* validateTheme(input.theme ?? DEFAULT_STATUS_PAGE_THEME)
				const draftComponents = input.components ?? []
				if (draftComponents.length > MAX_STATUS_PAGE_COMPONENTS) return yield* tooManyComponents()
				const components = yield* Effect.forEach(draftComponents, validateConfigComponent)
				const monitorIds = [
					...new Set(Arr.flatMap(components, (c) => (c.monitorId === null ? [] : [c.monitorId]))),
				]
				const now = yield* Clock.currentTimeMillis
				const id = StatusPageId.make(randomUUID())
				yield* dbExecuteSlug(slug)((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* ensureSlugFree(db, orgId, slug, null)
							yield* ensureMonitorsInOrg(db, orgId, monitorIds)
							// A new page starts at revision 1 > published 0, so the publisher picks it up.
							yield* db.run(
								PG.insertInto(StatusPages).values({
									id,
									orgId,
									name,
									slug,
									description,
									websiteUrl,
									logoUrl,
									logoDarkUrl,
									faviconUrl,
									supportUrl,
									privacyUrl,
									termsUrl,
									theme,
									showPoweredBy: input.showPoweredBy ?? true,
									autoIncidents: input.autoIncidents ?? "off",
									autoIncidentTemplate: normalizeAutoIncidentTemplate(
										input.autoIncidentTemplate,
									),
									breakGlassTokenSha256: null,
									breakGlassTokenSuffix: null,
									draft: input.draft ?? false,
									publishedAt: null,
									lastPublishError: null,
									createdBy: input.createdBy,
									createdAt: now,
									updatedAt: now,
								}),
							)
							const rows = Arr.map(components, (component, position) => ({
								id: StatusPageComponentId.make(randomUUID()),
								orgId,
								pageId: id,
								name: component.name,
								description: component.description,
								groupName: component.groupName,
								position,
								monitorId: component.monitorId,
								manualStatus: component.manualStatus,
								showUptime: component.showUptime,
								createdAt: now,
								updatedAt: now,
							}))
							if (rows.length > 0)
								yield* db.run(PG.insertInto(StatusPageComponents).values(rows))
						}),
					),
				)
				return yield* requirePage(orgId, id).pipe(
					Effect.catchTag("@maple/http/errors/StatusPageNotFoundError", () =>
						Effect.fail(
							new StatusPagePersistenceError({ message: "Created status page not found" }),
						),
					),
				)
			})

			const update = Effect.fn("StatusPagesService.update")(function* (
				orgId: OrgId,
				pageId: StatusPageId,
				patch: UpdateStatusPageInput,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				const name = patch.name !== undefined ? yield* validateName(patch.name, "Name") : undefined
				const slug = patch.slug !== undefined ? yield* validateSlug(patch.slug) : undefined
				const description =
					patch.description !== undefined
						? yield* validateText(patch.description, "Description")
						: undefined
				const websiteUrl =
					patch.websiteUrl !== undefined
						? yield* validateHttpsUrl(patch.websiteUrl, "Website URL")
						: undefined
				const logoUrl =
					patch.logoUrl !== undefined ? yield* validateImage(patch.logoUrl, "Logo URL") : undefined
				const logoDarkUrl =
					patch.logoDarkUrl !== undefined
						? yield* validateImage(patch.logoDarkUrl, "Dark mode logo URL")
						: undefined
				const faviconUrl =
					patch.faviconUrl !== undefined
						? yield* validateImage(patch.faviconUrl, "Favicon URL")
						: undefined
				const supportUrl =
					patch.supportUrl !== undefined
						? yield* validateHttpsUrl(patch.supportUrl, "Support URL")
						: undefined
				const privacyUrl =
					patch.privacyUrl !== undefined
						? yield* validateHttpsUrl(patch.privacyUrl, "Privacy policy URL")
						: undefined
				const termsUrl =
					patch.termsUrl !== undefined
						? yield* validateHttpsUrl(patch.termsUrl, "Terms of service URL")
						: undefined
				const now = yield* Clock.currentTimeMillis
				yield* dbExecuteSlug(slug ?? "")((db) =>
					db.transaction(
						Effect.gen(function* () {
							const current = yield* findPage(db, orgId, pageId, {
								lock:
									patch.theme !== undefined ||
									patch.autoIncidentTemplate !== undefined ||
									patch.visibility !== undefined,
							})
							if (patch.visibility !== undefined)
								yield* ensureVisibilityAllowed(db, current, patch.visibility)
							const theme =
								patch.theme !== undefined
									? yield* validateTheme({ ...current.theme, ...patch.theme })
									: undefined
							if (slug !== undefined) yield* ensureSlugFree(db, orgId, slug, pageId)
							// The old slug route stays at the edge until the publisher drains this.
							if (slug !== undefined && slug !== current.slug)
								yield* queueSlugRemoval(db, orgId, pageId, current.slug)
							yield* db.run(
								PG.update(StatusPages)
									.set({
										...Option.match(Option.fromUndefinedOr(name), {
											onNone: () => undefined,
											onSome: (name) => ({ name }),
										}),
										...Option.match(Option.fromUndefinedOr(slug), {
											onNone: () => undefined,
											onSome: (slug) => ({ slug }),
										}),
										// The rename queues the bare-slug route's removal, so the old slug frees up.
										...(slug !== undefined && slug !== current.slug
											? { legacySlugRoute: false }
											: undefined),
										...Option.match(Option.fromUndefinedOr(description), {
											onNone: () => undefined,
											onSome: (description) => ({ description }),
										}),
										...Option.match(Option.fromUndefinedOr(websiteUrl), {
											onNone: () => undefined,
											onSome: (websiteUrl) => ({ websiteUrl }),
										}),
										...Option.match(Option.fromUndefinedOr(logoUrl), {
											onNone: () => undefined,
											onSome: (logoUrl) => ({ logoUrl }),
										}),
										...Option.match(Option.fromUndefinedOr(logoDarkUrl), {
											onNone: () => undefined,
											onSome: (logoDarkUrl) => ({ logoDarkUrl }),
										}),
										...Option.match(Option.fromUndefinedOr(faviconUrl), {
											onNone: () => undefined,
											onSome: (faviconUrl) => ({ faviconUrl }),
										}),
										...Option.match(Option.fromUndefinedOr(supportUrl), {
											onNone: () => undefined,
											onSome: (supportUrl) => ({ supportUrl }),
										}),
										...Option.match(Option.fromUndefinedOr(privacyUrl), {
											onNone: () => undefined,
											onSome: (privacyUrl) => ({ privacyUrl }),
										}),
										...Option.match(Option.fromUndefinedOr(termsUrl), {
											onNone: () => undefined,
											onSome: (termsUrl) => ({ termsUrl }),
										}),
										...Option.match(Option.fromUndefinedOr(theme), {
											onNone: () => undefined,
											onSome: (theme) => ({ theme }),
										}),
										...Option.match(Option.fromUndefinedOr(patch.showPoweredBy), {
											onNone: () => undefined,
											onSome: (showPoweredBy) => ({ showPoweredBy }),
										}),
										...Option.match(Option.fromUndefinedOr(patch.autoIncidents), {
											onNone: () => undefined,
											onSome: (autoIncidents) => ({ autoIncidents }),
										}),
										...Option.match(Option.fromUndefinedOr(patch.autoIncidentTemplate), {
											onNone: () => undefined,
											onSome: (template) => ({
												autoIncidentTemplate: normalizeAutoIncidentTemplate(
													template,
													current.autoIncidentTemplate,
												),
											}),
										}),
										...Option.match(Option.fromUndefinedOr(patch.visibility), {
											onNone: () => undefined,
											onSome: (visibility) => ({ visibility }),
										}),
										updatedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)]),
							)
							yield* bumpPage(db, orgId, pageId)
						}),
					),
				)
				return yield* requirePage(orgId, pageId)
			})

			/** Components, incidents and updates go with it through the foreign-key cascade. */
			const remove = Effect.fn("StatusPagesService.remove")(function* (
				orgId: OrgId,
				pageId: StatusPageId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				const removed = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Queued before the delete reads the row; the publisher removes the edge copy.
							yield* queuePageRemoval(db, orgId, pageId)
							return yield* db.run(
								PG.deleteFrom(StatusPages)
									.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)])
									.returning("id"),
							)
						}),
					),
				)
				if (removed.length === 0) return yield* pageNotFound(pageId)
				return pageId
			})

			const makePublic = Effect.fn("StatusPagesService.makePublic")(function* (
				orgId: OrgId,
				pageId: StatusPageId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* findPage(db, orgId, pageId)
							const cleared = yield* db.run(
								PG.update(StatusPages)
									.set({ draft: false, updatedAt: now })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId), $.draft.eq(true)])
									.returning("id"),
							)
							if (cleared.length > 0) yield* bumpPage(db, orgId, pageId)
						}),
					),
				)
				return yield* requirePage(orgId, pageId)
			})

			const rotateBreakGlassToken = Effect.fn("StatusPagesService.rotateBreakGlassToken")(function* (
				orgId: OrgId,
				pageId: StatusPageId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				const token = newBreakGlassToken()
				const hash = yield* Effect.promise(() => sha256Base64Url(token))
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* findPage(db, orgId, pageId)
							yield* db.run(
								PG.update(StatusPages)
									.set({
										breakGlassTokenSha256: hash,
										breakGlassTokenSuffix: Str.slice(-6)(token),
										updatedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)]),
							)
							// The edge checks the published hash, so a rotation must republish.
							yield* bumpPage(db, orgId, pageId)
						}),
					),
				)
				return token
			})

			const revokeBreakGlassToken = Effect.fn("StatusPagesService.revokeBreakGlassToken")(function* (
				orgId: OrgId,
				pageId: StatusPageId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* findPage(db, orgId, pageId)
							yield* db.run(
								PG.update(StatusPages)
									.set({
										breakGlassTokenSha256: null,
										breakGlassTokenSuffix: null,
										updatedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)]),
							)
							yield* bumpPage(db, orgId, pageId)
						}),
					),
				)
			})

			const setPassword = Effect.fn("StatusPagesService.setPassword")(function* (
				orgId: OrgId,
				pageId: StatusPageId,
				password: string,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				if (
					password.length < STATUS_PAGE_PASSWORD_MIN_LENGTH ||
					password.length > STATUS_PAGE_PASSWORD_MAX_LENGTH
				)
					return yield* invalid(
						`A page password has ${STATUS_PAGE_PASSWORD_MIN_LENGTH} to ${STATUS_PAGE_PASSWORD_MAX_LENGTH} characters`,
					)
				const passwordHash = yield* hashStatusPagePassword(password)
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* findPage(db, orgId, pageId)
							yield* db.run(
								PG.update(StatusPages)
									.set({ passwordHash, updatedAt: now })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)]),
							)
							// The edge checks the published hash, so a new password must republish.
							yield* bumpPage(db, orgId, pageId)
						}),
					),
				)
				return yield* requirePage(orgId, pageId)
			})

			const removePassword = Effect.fn("StatusPagesService.removePassword")(function* (
				orgId: OrgId,
				pageId: StatusPageId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const current = yield* findPage(db, orgId, pageId, { lock: true })
							if (current.visibility === "password")
								return yield* invalid(
									"Make the page public or internal before removing its password",
								)
							yield* db.run(
								PG.update(StatusPages)
									.set({ passwordHash: null, updatedAt: now })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)]),
							)
						}),
					),
				)
				return yield* requirePage(orgId, pageId)
			})

			return {
				...makeIncidentManagement({ dbExecute, findPage }),
				...makeComponentManagement({ dbExecute, findPage, lockPage }),
				...makeConfigManagement({
					dbExecute,
					dbExecuteSlug,
					findPage,
					lockPage,
					ensureVisibilityAllowed,
					ensureSlugFree,
				}),
				list,
				get,
				create,
				update,
				remove,
				makePublic,
				rotateBreakGlassToken,
				revokeBreakGlassToken,
				setPassword,
				removePassword,
			} satisfies StatusPagesServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
