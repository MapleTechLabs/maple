import { customerHasFlag, ENTERPRISE_SCIM_FEATURE_ID, ENTERPRISE_SSO_FEATURE_ID } from "@maple/domain/billing"
import {
	EnterpriseSsoConflictError,
	EnterpriseSsoDocument,
	EnterpriseSsoInvalidError,
	EnterpriseSsoNotEntitledError,
	EnterpriseSsoNotFoundError,
	EnterpriseSsoUnavailableError,
	ScimDirectoryDocument,
	ScimGroupDocument,
	ScimRoleMappingDocument,
	SsoBypassUserDocument,
	SsoConnectionDocument,
	ssoProtocolOf,
	type OrgId,
	type SsoConnectionRequest,
	type SsoProvider,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	OrgDirectoryGroups,
	OrgSsoConnections,
	OrgSsoDomains,
	type OrgSsoConnectionRow,
} from "@maple/db/tables"
import { EdgeCacheService } from "@maple/cache"
import {
	Array as Arr,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Schedule,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { ensureOk, readCustomerCached } from "@maple/backend-core/billing/autumn-client"
import { AutumnClient } from "@maple/backend-core/billing/autumn-http"
import { DnsTxtResolver } from "@maple/backend-platform/DnsTxtResolver"
import {
	ClerkSsoGateway,
	type ClerkSsoConnection,
	type ClerkSsoConnectionInput,
	type ClerkSsoDirectory,
} from "./ClerkSsoGateway"
import {
	byDomain,
	byGroupName,
	challengeRecordName,
	decodeUserId,
	fromClerk,
	isMappedRole,
	iso,
	isProvider,
	normalizeDomain,
	orEmpty,
	orMissing,
	toDirectoryDocument,
	toDomainDocument,
	unavailable,
	undo,
	type AddOn,
	type DirectoryGroupEvent,
	type EnterpriseSsoServiceApi,
	type SsoWriteError,
} from "./sso-shared"
import { makeSsoDomains } from "./sso-domains"
import { makeScimDirectoryLifecycle } from "./scim-directory"
import { makeSsoRoleMappings } from "./sso-role-mappings"

export { challengeRecordName, normalizeDomain }
export type { DirectoryGroupEvent, EnterpriseSsoServiceApi, SsoWriteError }

type Entitlement = "entitled" | "not_entitled" | "unknown"
interface Entitlements {
	readonly sso: Entitlement
	readonly scim: Entitlement
}

const ADD_ON_FEATURES = { sso: ENTERPRISE_SSO_FEATURE_ID, scim: ENTERPRISE_SCIM_FEATURE_ID } as const
const ADD_ON_REFUSALS = {
	sso: "Single sign-on is a $100/month add-on. Add it under Settings, SSO & SCIM.",
	scim: "SCIM provisioning is a $100/month add-on. Add it under Settings, SSO & SCIM.",
} as const

const toPersistenceError = makePersistenceErrorMapper(
	EnterpriseSsoUnavailableError,
	"SSO settings persistence failure",
)

/**
 * True when an edit changes nothing but the SAML certificate or IdP metadata, or the OIDC client
 * secret: the one edit an organization can still make after its add-on ended.
 */
const replacesCredentialsOnly = (current: ClerkSsoConnection, request: SsoConnectionRequest): boolean => {
	const domains = Arr.dedupe(Arr.map(request.domains, normalizeDomain))
	const sameDomains =
		domains.length === current.domains.length &&
		Arr.every(domains, (d) => Arr.contains(current.domains, d))
	if (Str.trim(request.name) !== current.name || !sameDomains) return false
	const { saml, oidc } = request
	const samlKept =
		saml === undefined ||
		((saml.ssoUrl === undefined || saml.ssoUrl === current.saml?.idpSsoUrl) &&
			(saml.entityId === undefined || saml.entityId === current.saml?.idpEntityId))
	const oidcKept =
		oidc === undefined ||
		(oidc.discoveryUrl === current.oidc?.discoveryUrl && oidc.clientId === current.oidc?.clientId)
	return samlKept && oidcKept
}

export class EnterpriseSsoService extends Context.Service<EnterpriseSsoService, EnterpriseSsoServiceApi>()(
	"@maple/backend/services/org/enterprise-sso/EnterpriseSsoService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const edgeCache = yield* EdgeCacheService
			const autumn = yield* AutumnClient
			const billingCustomers = yield* BillingCustomerResolver
			const clerk = yield* ClerkSsoGateway
			const dns = yield* DnsTxtResolver
			const dbExecute = makeDbExecute(database, "EnterpriseSsoService", toPersistenceError)

			// Billing that is not configured (self-hosted, local dev) sells nothing: everything is on.
			// One customer read answers both add-ons.
			const entitlements = (orgId: OrgId): Effect.Effect<Entitlements> => {
				const all = (state: Entitlement): Entitlements => ({ sso: state, scim: state })
				return billingCustomers.customerFor(orgId).pipe(
					Effect.flatMap((customerId) => readCustomerCached(edgeCache, autumn, customerId)),
					Effect.flatMap(({ result }) => ensureOk(result)),
					Effect.map((customer): Entitlements => ({
						sso: customerHasFlag(customer, ADD_ON_FEATURES.sso) ? "entitled" : "not_entitled",
						scim: customerHasFlag(customer, ADD_ON_FEATURES.scim) ? "entitled" : "not_entitled",
					})),
					Effect.catchTags({
						"@maple/http/errors/BillingNotConfiguredError": () => Effect.succeed(all("entitled")),
						"@maple/http/errors/BillingUpstreamError": (error) =>
							Effect.logWarning("Could not read the SSO add-on entitlements").pipe(
								Effect.annotateLogs({ orgId, error: error.message }),
								Effect.as(all("unknown")),
							),
						"@maple/http/errors/BillingAccountPersistenceError": (error) =>
							Effect.logWarning("Could not read the SSO add-on entitlements").pipe(
								Effect.annotateLogs({ orgId, error: error.message }),
								Effect.as(all("unknown")),
							),
					}),
				)
			}

			const requireClerk = clerk.available
				? Effect.void
				: Effect.fail(
						new EnterpriseSsoInvalidError({
							message:
								"Single sign-on needs Maple's hosted sign-in; this deployment runs without it.",
						}),
					)

			/** Every set-up write starts here: Clerk mode, and the org holds the add-on the write needs. */
			const requireEntitled = Effect.fn("EnterpriseSsoService.requireEntitled")(function* (
				orgId: OrgId,
				addOn: AddOn,
			) {
				yield* Effect.annotateCurrentSpan({ "maple.sso.add_on": addOn })
				yield* requireClerk
				const state = (yield* entitlements(orgId))[addOn]
				if (state === "not_entitled") {
					return yield* new EnterpriseSsoNotEntitledError({ message: ADD_ON_REFUSALS[addOn] })
				}
				if (state === "unknown") {
					return yield* new EnterpriseSsoUnavailableError({
						message: "Could not confirm the add-on with billing.",
					})
				}
			})

			const loadDomains = (orgId: OrgId) =>
				dbExecute((db) =>
					db.run(
						PG.from(OrgSsoDomains)
							.select()
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)

			const loadConnectionRow = (orgId: OrgId) =>
				dbExecute((db) =>
					db.run(
						PG.from(OrgSsoConnections)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				).pipe(Effect.map((rows) => Option.fromUndefinedOr(rows[0])))

			const requireConnectionRow = (orgId: OrgId) =>
				loadConnectionRow(orgId).pipe(
					Effect.flatMap(
						Option.match({
							onNone: () =>
								Effect.fail(
									new EnterpriseSsoNotFoundError({
										message: "Connect an identity provider first.",
									}),
								),
							onSome: Effect.succeed,
						}),
					),
				)

			const requireDirectoryId = (row: OrgSsoConnectionRow) =>
				row.clerkDirectoryId === null
					? Effect.fail(
							new EnterpriseSsoNotFoundError({ message: "Set up SCIM provisioning first." }),
						)
					: Effect.succeed(row.clerkDirectoryId)

			const toConnectionDocument = (c: ClerkSsoConnection) => {
				const provider = isProvider(c.provider) ? c.provider : "saml_custom"
				return new SsoConnectionDocument({
					name: c.name,
					provider,
					protocol: ssoProtocolOf(provider),
					domains: c.domains,
					enforced: c.active,
					acsUrl: c.saml?.acsUrl ?? null,
					spEntityId: c.saml?.spEntityId ?? null,
					spMetadataUrl: c.saml?.spMetadataUrl ?? null,
					idpMetadataUrl: c.saml?.idpMetadataUrl ?? null,
					idpSsoUrl: c.saml?.idpSsoUrl ?? null,
					idpEntityId: c.saml?.idpEntityId ?? null,
					idpCertificateExpiresAt:
						c.saml?.certificateExpiresAt === null || c.saml?.certificateExpiresAt === undefined
							? null
							: iso(c.saml.certificateExpiresAt),
					oidcDiscoveryUrl: c.oidc?.discoveryUrl ?? null,
					oidcClientId: c.oidc?.clientId ?? null,
					oidcRedirectUri: c.oidc?.redirectUri ?? null,
					createdAt: iso(c.createdAt),
				})
			}

			/** The connection's state alone: its name, domains and whether it is required. */
			const toConnectionSummary = (c: ClerkSsoConnection) =>
				new SsoConnectionDocument({
					...toConnectionDocument(c),
					acsUrl: null,
					spEntityId: null,
					spMetadataUrl: null,
					idpMetadataUrl: null,
					idpSsoUrl: null,
					idpEntityId: null,
					idpCertificateExpiresAt: null,
					oidcDiscoveryUrl: null,
					oidcClientId: null,
					oidcRedirectUri: null,
				})

			const toDirectorySummary = (d: ClerkSsoDirectory) =>
				new ScimDirectoryDocument({
					enabled: d.enabled,
					paused: d.paused,
					createdAt: iso(d.created_at),
				})

			// A summary never asks Clerk or the database for mappings, groups or the bypass list.
			const read = Effect.fn("EnterpriseSsoService.read")(function* (
				orgId: OrgId,
				scope: "full" | "summary",
			) {
				const full = scope === "full"
				yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.read_scope": scope })
				const [domains, row, entitled] = yield* Effect.all(
					[loadDomains(orgId), loadConnectionRow(orgId), entitlements(orgId)],
					{ concurrency: "unbounded" },
				)
				const empty = {
					connection: null,
					directory: null,
					roleMappings: [],
					groups: [],
					bypassUsers: [],
				}
				const clerkSide = Option.isNone(row)
					? Effect.succeed(empty)
					: Effect.gen(function* () {
							const { clerkConnectionId, clerkDirectoryId } = row.value
							const [connection, directory, mappings, bypass, groups] = yield* Effect.all(
								[
									orMissing(clerk.getConnection(clerkConnectionId)),
									clerkDirectoryId === null
										? Effect.succeed(Option.none<ClerkSsoDirectory>())
										: orMissing(clerk.getDirectory(clerkDirectoryId)),
									clerkDirectoryId === null || !full
										? Effect.succeed([])
										: clerk.listRoleMappings(clerkDirectoryId).pipe(orEmpty),
									full
										? clerk.listBypassUsers(clerkConnectionId).pipe(orEmpty)
										: Effect.succeed([]),
									clerkDirectoryId === null || !full
										? Effect.succeed([])
										: dbExecute((db) =>
												db.run(
													PG.from(OrgDirectoryGroups)
														.select()
														.where(($) => [
															$.orgId.eq(orgId),
															$.directoryId.eq(clerkDirectoryId),
															$.deletedAt.isNull(),
														]),
												),
											),
								],
								{ concurrency: "unbounded" },
							).pipe(
								Effect.catchTag("@maple/auth/ClerkRequestError", (e) =>
									Effect.fail(unavailable(e)),
								),
							)
							// Removed in Clerk's dashboard or a half-finished delete: show it as not set up.
							if (Option.isNone(connection)) return empty
							const names = new Map(Arr.map(groups, (g) => [g.groupId, g.displayName] as const))
							return {
								connection: full
									? toConnectionDocument(connection.value)
									: toConnectionSummary(connection.value),
								directory: Option.match(directory, {
									onNone: () => null,
									onSome: full ? toDirectoryDocument : toDirectorySummary,
								}),
								roleMappings: Arr.flatMap(mappings, (m) =>
									isMappedRole(m.roleKey)
										? [
												new ScimRoleMappingDocument({
													groupId: m.groupId,
													groupName: m.groupName ?? names.get(m.groupId) ?? null,
													role: m.roleKey,
												}),
											]
										: [],
								),
								groups: Arr.sort(
									Arr.map(
										groups,
										(g) =>
											new ScimGroupDocument({
												groupId: g.groupId,
												displayName: g.displayName,
											}),
									),
									byGroupName,
								),
								bypassUsers: Arr.map(
									bypass,
									(u) =>
										new SsoBypassUserDocument({
											userId: decodeUserId(u.userId),
											identifier: u.identifier,
										}),
								),
							}
						})
				const side = yield* clerkSide
				return new EnterpriseSsoDocument({
					// An outage reads as entitled: the page should not flash an upsell at a paying org.
					ssoEntitled: entitled.sso !== "not_entitled",
					scimEntitled: entitled.scim !== "not_entitled",
					domains: Arr.sort(Arr.map(domains, toDomainDocument), byDomain),
					...side,
				})
			})

			const get = (orgId: OrgId) => read(orgId, "full")
			const getSummary = (orgId: OrgId) => read(orgId, "summary")

			const { addDomain, verifyDomain, removeDomain, requireDomainProof } = makeSsoDomains({
				dbExecute,
				clerk,
				dns,
				requireEntitled,
				get,
				loadDomains,
				loadConnectionRow,
			})

			/** The request's domains, all verified by this org, and the IdP settings its protocol needs. */
			const connectionInput = Effect.fn("EnterpriseSsoService.connectionInput")(function* (
				orgId: OrgId,
				request: SsoConnectionRequest,
				provider: SsoProvider,
				mode: "create" | "update",
			) {
				const domains = Arr.dedupe(Arr.map(request.domains, normalizeDomain))
				const rows = yield* loadDomains(orgId)
				const verified = new Set(
					Arr.map(
						Arr.filter(rows, (d) => d.status === "verified"),
						(d) => d.domain,
					),
				)
				const unverified = Arr.filter(domains, (d) => !verified.has(d))
				if (unverified.length > 0) {
					return yield* new EnterpriseSsoInvalidError({
						message: `Verify ${Arr.join(unverified, ", ")} before using it for SSO.`,
					})
				}
				const base = { name: Str.trim(request.name), domains }
				if (ssoProtocolOf(provider) === "saml") {
					const saml = request.saml
					// On an edit an omitted certificate keeps the one Clerk holds; a new connection needs it.
					const manual =
						saml?.ssoUrl !== undefined &&
						saml.entityId !== undefined &&
						(saml.certificate !== undefined || mode === "update")
					if (saml === undefined || (saml.metadataUrl === undefined && !manual)) {
						if (mode === "update" && saml === undefined)
							return base satisfies ClerkSsoConnectionInput
						return yield* new EnterpriseSsoInvalidError({
							message:
								"Give the IdP metadata URL, or its SSO URL, entity ID and signing certificate.",
						})
					}
					return { ...base, saml } satisfies ClerkSsoConnectionInput
				} else {
					const oidc = request.oidc
					if (oidc === undefined) {
						if (mode === "update") return base satisfies ClerkSsoConnectionInput
						return yield* new EnterpriseSsoInvalidError({
							message: "Give the OIDC discovery URL, client ID and client secret.",
						})
					}
					if (mode === "create" && (oidc.clientSecret === undefined || oidc.clientSecret === "")) {
						return yield* new EnterpriseSsoInvalidError({
							message: "Give the OIDC client secret.",
						})
					}
					return { ...base, oidc } satisfies ClerkSsoConnectionInput
				}
			})

			const createConnection = Effect.fn("EnterpriseSsoService.createConnection")(function* (
				orgId: OrgId,
				userId: UserId,
				request: SsoConnectionRequest,
			) {
				yield* requireEntitled(orgId, "sso")
				yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.provider": request.provider })
				const existing = yield* reconcileRow(orgId)
				if (Option.isSome(existing)) {
					return yield* new EnterpriseSsoConflictError({
						message: "This organization already has an identity provider connected.",
					})
				}
				const input = yield* connectionInput(orgId, request, request.provider, "create")
				yield* requireDomainProof(orgId, input.domains)
				// Uninterruptible so a dropped request cannot strand a Clerk connection Maple never saved:
				// one Maple cannot find again would claim the domains forever.
				yield* Effect.uninterruptible(
					Effect.gen(function* () {
						const connection = yield* clerk
							.createConnection(orgId, request.provider, input)
							.pipe(Effect.mapError(fromClerk))
						const now = yield* Clock.currentTimeMillis
						yield* dbExecute((db) =>
							db.run(
								PG.insertInto(OrgSsoConnections).values({
									orgId,
									clerkConnectionId: connection.id,
									clerkDirectoryId: null,
									createdAt: now,
									createdBy: userId,
									updatedAt: now,
								}),
							),
						).pipe(
							Effect.onError(() => undo("connection", clerk.deleteConnection(connection.id))),
						)
					}),
				)
				return yield* get(orgId)
			})

			const updateConnection = Effect.fn("EnterpriseSsoService.updateConnection")(function* (
				orgId: OrgId,
				request: SsoConnectionRequest,
			) {
				yield* requireClerk
				const row = yield* requireConnectionRow(orgId)
				const current = yield* clerk
					.getConnection(row.clerkConnectionId)
					.pipe(Effect.mapError(fromClerk))
				// Replacing a compromised certificate or client secret stays open after the add-on ends.
				const credentialsOnly = replacesCredentialsOnly(current, request)
				yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.credentials_only": credentialsOnly })
				if (!credentialsOnly) yield* requireEntitled(orgId, "sso")
				const provider = isProvider(current.provider) ? current.provider : request.provider
				const input = yield* connectionInput(orgId, request, provider, "update")
				// A domain the connection did not route before starts to matter here.
				yield* requireDomainProof(
					orgId,
					Arr.filter(input.domains, (d) => !Arr.contains(current.domains, d)),
				)
				yield* clerk.updateConnection(row.clerkConnectionId, input).pipe(Effect.mapError(fromClerk))
				yield* touch(orgId)
				return yield* get(orgId)
			})

			const touch = (orgId: OrgId, set: { clerkDirectoryId?: string | null } = {}) =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						dbExecute((db) =>
							db.run(
								PG.update(OrgSsoConnections)
									.set({ updatedAt: now, ...set })
									.where(($) => [$.orgId.eq(orgId)]),
							),
						),
					),
				)

			const setEnforcement = Effect.fn("EnterpriseSsoService.setEnforcement")(function* (
				orgId: OrgId,
				enforced: boolean,
			) {
				// Relaxing is always allowed: an org that lost the plan must still be able to get out.
				if (enforced) yield* requireEntitled(orgId, "sso")
				yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.enforced": enforced })
				const row = yield* requireConnectionRow(orgId)
				if (enforced) {
					const connection = yield* clerk
						.getConnection(row.clerkConnectionId)
						.pipe(Effect.mapError(fromClerk))
					yield* requireDomainProof(orgId, connection.domains)
				}
				yield* clerk
					.updateConnection(row.clerkConnectionId, { active: enforced })
					.pipe(Effect.mapError(fromClerk))
				yield* touch(orgId)
				return yield* get(orgId)
			})

			const clearDirectory = (orgId: OrgId, directoryId: string) =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						dbExecute((db) =>
							db.run(
								PG.update(OrgSsoConnections)
									.set({ clerkDirectoryId: null, updatedAt: now })
									.where(($) => [$.orgId.eq(orgId), $.clerkDirectoryId.eq(directoryId)]),
							),
						),
					),
				)

			/**
			 * The org's row with ids Clerk has confirmed deleted (404) cleared, so a connection or
			 * directory removed in Clerk's dashboard does not block setting up a new one.
			 */
			const reconcileRow = Effect.fn("EnterpriseSsoService.reconcileRow")(function* (orgId: OrgId) {
				const row = yield* loadConnectionRow(orgId)
				if (Option.isNone(row)) return Option.none<OrgSsoConnectionRow>()
				const { clerkConnectionId, clerkDirectoryId } = row.value
				const [connection, directory] = yield* Effect.all(
					[
						orMissing(clerk.getConnection(clerkConnectionId)),
						clerkDirectoryId === null
							? Effect.succeedSome(null)
							: orMissing(clerk.getDirectory(clerkDirectoryId)),
					],
					{ concurrency: "unbounded" },
				).pipe(Effect.mapError(fromClerk))
				const dropGroups = (directoryId: string) =>
					dbExecute((db) =>
						db.run(
							PG.deleteFrom(OrgDirectoryGroups).where(($) => [
								$.orgId.eq(orgId),
								$.directoryId.eq(directoryId),
							]),
						),
					)
				if (Option.isNone(connection)) {
					yield* Effect.annotateCurrentSpan({ "maple.sso.reconciled": "connection" })
					yield* dbExecute((db) =>
						db.run(
							PG.deleteFrom(OrgSsoConnections).where(($) => [
								$.orgId.eq(orgId),
								$.clerkConnectionId.eq(clerkConnectionId),
							]),
						),
					)
					if (clerkDirectoryId !== null) yield* dropGroups(clerkDirectoryId)
					return Option.none<OrgSsoConnectionRow>()
				}
				if (clerkDirectoryId !== null && Option.isNone(directory)) {
					yield* Effect.annotateCurrentSpan({ "maple.sso.reconciled": "directory" })
					yield* clearDirectory(orgId, clerkDirectoryId)
					yield* dropGroups(clerkDirectoryId)
					return Option.some({ ...row.value, clerkDirectoryId: null })
				}
				return row
			})

			/** Clerk first, then the row and groups, so the row never points at a deleted directory. */
			const dropDirectory = (orgId: OrgId, directoryId: string) =>
				clerk.deleteDirectory(directoryId).pipe(
					Effect.catchIf(
						(e) => e.status === 404,
						() => Effect.void,
					),
					Effect.mapError(fromClerk),
					// Only this directory's binding: a slower, overlapping delete must not clear a newer one.
					Effect.andThen(clearDirectory(orgId, directoryId)),
					Effect.andThen(
						dbExecute((db) =>
							db.run(
								PG.deleteFrom(OrgDirectoryGroups).where(($) => [
									$.orgId.eq(orgId),
									$.directoryId.eq(directoryId),
								]),
							),
						),
					),
				)

			/** The directory, then the connection, then the row; each step tolerates one already gone. */
			const dropConnection = Effect.fn("EnterpriseSsoService.dropConnection")(function* (
				orgId: OrgId,
				row: OrgSsoConnectionRow,
			) {
				// Clerk removes the connection's bypass entries itself when the connection is deleted.
				if (row.clerkDirectoryId !== null) yield* dropDirectory(orgId, row.clerkDirectoryId)
				yield* clerk.deleteConnection(row.clerkConnectionId).pipe(
					Effect.catchIf(
						(e) => e.status === 404,
						() => Effect.void,
					),
					Effect.mapError(fromClerk),
				)
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(OrgSsoConnections).where(($) => [
							$.orgId.eq(orgId),
							$.clerkConnectionId.eq(row.clerkConnectionId),
						]),
					),
				)
			})

			const deleteConnection = Effect.fn("EnterpriseSsoService.deleteConnection")(function* (
				orgId: OrgId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const row = yield* requireConnectionRow(orgId)
				yield* dropConnection(orgId, row)
				return yield* get(orgId)
			})

			const removeForDeletedOrganization = Effect.fn(
				"EnterpriseSsoService.removeForDeletedOrganization",
			)(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const row = yield* loadConnectionRow(orgId)
				yield* Effect.annotateCurrentSpan({ "maple.sso.configured": Option.isSome(row) })
				if (Option.isNone(row)) return
				// Without Clerk configured its side cannot be reached, and refusing would block the
				// deletion for good: the ids are logged so what is left there can be removed by hand.
				if (!clerk.available) {
					return yield* Effect.logWarning(
						"Organization deleted with an SSO connection the identity service could not be asked to remove",
					).pipe(
						Effect.annotateLogs({
							orgId,
							"maple.sso.connection_id": row.value.clerkConnectionId,
							"maple.sso.directory_id": row.value.clerkDirectoryId ?? "none",
						}),
					)
				}
				yield* dropConnection(orgId, row.value)
			})

			const claimDirectory = (orgId: OrgId, connectionId: string, directoryId: string) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					// Claims the slot only if still empty: of two concurrent set-ups, one wins.
					const claimed = yield* dbExecute((db) =>
						db.run(
							PG.update(OrgSsoConnections)
								.set({ clerkDirectoryId: directoryId, updatedAt: now })
								.where(($) => [
									$.orgId.eq(orgId),
									// The connection it was made for: a replaced connection must not inherit it.
									$.clerkConnectionId.eq(connectionId),
									$.clerkDirectoryId.isNull(),
								])
								.returning("orgId"),
						),
					)
					return claimed.length > 0
				})

			const { createDirectory, rotateDirectoryToken, setDirectoryState, deleteDirectory } =
				makeScimDirectoryLifecycle({
					clerk,
					requireClerk,
					requireScim: (orgId) => requireEntitled(orgId, "scim"),
					reconcileRow,
					requireDirectory: (orgId) =>
						requireConnectionRow(orgId).pipe(Effect.flatMap(requireDirectoryId)),
					claimDirectory,
					touch,
					dropDirectory,
					get,
					loadDomains,
				})

			const {
				setRoleMappings,
				addBypassUser,
				removeBypassUser,
				removeFormerMemberBypass,
				applyDirectoryGroup,
			} = makeSsoRoleMappings({
				dbExecute,
				clerk,
				requireEntitled,
				loadConnectionRow,
				requireConnectionRow,
				requireDirectoryId,
				touch,
				get,
			})

			const confirmDeprovisioned = Effect.fn("EnterpriseSsoService.confirmDeprovisioned")(function* (
				userId: UserId,
			) {
				const state = yield* clerk.isDeprovisioned(userId).pipe(
					// A blip should not decide it: retry briefly, then fail closed.
					Effect.retry({ schedule: Schedule.exponential(Duration.millis(200)), times: 2 }),
					Effect.catch((error) =>
						Effect.logWarning(
							"Could not confirm a deprovisioning with Clerk; sweeping anyway",
						).pipe(Effect.annotateLogs({ userId, error: error.message }), Effect.as(true)),
					),
				)
				yield* Effect.annotateCurrentSpan({ "maple.sso.still_deprovisioned": state })
				return state
			})

			return {
				confirmDeprovisioned,
				get,
				getSummary,
				addDomain,
				verifyDomain,
				removeDomain,
				createConnection,
				updateConnection,
				setEnforcement,
				deleteConnection,
				removeForDeletedOrganization,
				createDirectory,
				rotateDirectoryToken,
				setDirectoryState,
				deleteDirectory,
				setRoleMappings,
				addBypassUser,
				removeBypassUser,
				removeFormerMemberBypass,
				applyDirectoryGroup,
			} satisfies EnterpriseSsoServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				AutumnClient.layer,
				BillingCustomerResolver.layer,
				ClerkSsoGateway.layer,
				DnsTxtResolver.layer,
			),
		),
	)

	/** Serves only the webhook's paths, for route tests; settings calls fail. */
	static readonly webhookOnly = (
		apply: EnterpriseSsoServiceApi["applyDirectoryGroup"],
		confirmDeprovisioned: EnterpriseSsoServiceApi["confirmDeprovisioned"] = () => Effect.succeed(true),
		removeFormerMemberBypass: EnterpriseSsoServiceApi["removeFormerMemberBypass"] = () =>
			Effect.succeed("not_listed"),
	) => {
		const unserved = Effect.fail(
			new EnterpriseSsoUnavailableError({ message: "webhookOnly serves webhooks only" }),
		)
		return Layer.succeed(this, {
			get: () => unserved,
			getSummary: () => unserved,
			addDomain: () => unserved,
			verifyDomain: () => unserved,
			removeDomain: () => unserved,
			createConnection: () => unserved,
			updateConnection: () => unserved,
			setEnforcement: () => unserved,
			deleteConnection: () => unserved,
			removeForDeletedOrganization: () => unserved,
			createDirectory: () => unserved,
			rotateDirectoryToken: () => unserved,
			setDirectoryState: () => unserved,
			deleteDirectory: () => unserved,
			setRoleMappings: () => unserved,
			addBypassUser: () => unserved,
			removeBypassUser: () => unserved,
			removeFormerMemberBypass,
			applyDirectoryGroup: apply,
			confirmDeprovisioned,
		})
	}
}
