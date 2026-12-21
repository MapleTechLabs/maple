import {
	EnterpriseSsoConflictError,
	EnterpriseSsoDomainProofError,
	EnterpriseSsoInvalidError,
	EnterpriseSsoNotEntitledError,
	EnterpriseSsoNotFoundError,
	EnterpriseSsoUnavailableError,
	IsoDateTimeString,
	ScimDirectoryDocument,
	ScimGroupDocument,
	SSO_CHALLENGE_RECORD_PREFIX,
	SsoDomainDocument,
	SsoDomainName,
	SsoMappedRole,
	SsoProvider,
	type EnterpriseSsoDocument,
	type OrgId,
	type ScimTokenIssued,
	type SsoConnectionRequest,
	UserId,
} from "@maple/domain/http"
import type { OrgSsoDomainRow } from "@maple/db/tables"
import type { ClerkRequestError } from "@maple/auth"
import type { ClerkSsoDirectory } from "./ClerkSsoGateway"
import { DateTime, Effect, Option, Order, Schema, String as Str } from "effect"

/** Which add-on a write needs. */
export type AddOn = "sso" | "scim"

export type SsoWriteError =
	| EnterpriseSsoUnavailableError
	| EnterpriseSsoNotEntitledError
	| EnterpriseSsoInvalidError
	| EnterpriseSsoConflictError
	| EnterpriseSsoDomainProofError
	| EnterpriseSsoNotFoundError

export interface DirectoryGroupEvent {
	readonly directoryId: string
	readonly groupId: string
	readonly displayName: string
	readonly updatedAt: number
	readonly deleted: boolean
}

export interface EnterpriseSsoServiceApi {
	readonly get: (orgId: OrgId) => Effect.Effect<EnterpriseSsoDocument, EnterpriseSsoUnavailableError>
	/**
	 * The state a reader without `sso:manage` may see: the domains, whether an IdP is connected and
	 * required, and whether SCIM runs. No IdP or service provider values, endpoint, groups or people.
	 */
	readonly getSummary: (orgId: OrgId) => Effect.Effect<EnterpriseSsoDocument, EnterpriseSsoUnavailableError>
	readonly addDomain: (
		orgId: OrgId,
		userId: UserId,
		domain: string,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly verifyDomain: (
		orgId: OrgId,
		domain: string,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly removeDomain: (
		orgId: OrgId,
		domain: string,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly createConnection: (
		orgId: OrgId,
		userId: UserId,
		request: SsoConnectionRequest,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly updateConnection: (
		orgId: OrgId,
		request: SsoConnectionRequest,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly setEnforcement: (
		orgId: OrgId,
		enforced: boolean,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly deleteConnection: (orgId: OrgId) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	/**
	 * Deletes the Clerk connection and SCIM directory of an organization that is being deleted, so
	 * nothing keeps claiming its domains. Nothing configured is success; a Clerk failure is raised.
	 */
	readonly removeForDeletedOrganization: (orgId: OrgId) => Effect.Effect<void, SsoWriteError>
	readonly createDirectory: (orgId: OrgId) => Effect.Effect<ScimTokenIssued, SsoWriteError>
	readonly rotateDirectoryToken: (orgId: OrgId) => Effect.Effect<ScimTokenIssued, SsoWriteError>
	readonly setDirectoryState: (
		orgId: OrgId,
		paused: boolean,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly deleteDirectory: (orgId: OrgId) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly setRoleMappings: (
		orgId: OrgId,
		mappings: ReadonlyArray<{ readonly groupId: string; readonly role: SsoMappedRole }>,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly addBypassUser: (
		orgId: OrgId,
		userId: UserId,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	readonly removeBypassUser: (
		orgId: OrgId,
		userId: UserId,
	) => Effect.Effect<EnterpriseSsoDocument, SsoWriteError>
	/**
	 * Takes someone who left the organization off its bypass list. Not listed is success, and an
	 * entry another organization's connection also serves stays, as in `removeBypassUser`.
	 */
	readonly removeFormerMemberBypass: (
		orgId: OrgId,
		userId: UserId,
	) => Effect.Effect<"removed" | "not_listed" | "kept", EnterpriseSsoUnavailableError>
	/**
	 * Applies a `directoryGroup.*` webhook. `not_here` when no org in this region owns the directory:
	 * each region receives every event and only the home region holds the row.
	 */
	readonly applyDirectoryGroup: (
		event: DirectoryGroupEvent,
	) => Effect.Effect<"applied" | "not_here", EnterpriseSsoUnavailableError>
	/**
	 * Whether Clerk still holds the user deprovisioned, asked before a `deprovisioned` webhook
	 * sweeps: deliveries are unordered, so an old one must not revoke keys made after reactivation.
	 * Fails closed: an unanswered lookup or a deleted user reads as deprovisioned.
	 */
	readonly confirmDeprovisioned: (userId: UserId) => Effect.Effect<boolean>
}

const decodeIso = Schema.decodeUnknownSync(IsoDateTimeString)
export const iso = (ms: number) => decodeIso(DateTime.formatIso(DateTime.makeUnsafe(ms)))
export const isDomainName = Schema.is(SsoDomainName)
export const isMappedRole = Schema.is(SsoMappedRole)
export const isProvider = Schema.is(SsoProvider)
export const decodeUserId = Schema.decodeSync(UserId)
export const byDomain = Order.mapInput(Str.Order, (d: SsoDomainDocument) => d.domain)
export const byGroupName = Order.mapInput(Str.Order, (g: ScimGroupDocument) => g.displayName)

/** A Clerk object deleted out from under Maple reads as missing, not as an outage. */
export const orMissing = <A>(effect: Effect.Effect<A, ClerkRequestError>) =>
	effect.pipe(
		Effect.asSome,
		Effect.catchIf(
			(e) => e.status === 404,
			() => Effect.succeed(Option.none<A>()),
		),
	)

export const orEmpty = <A>(effect: Effect.Effect<ReadonlyArray<A>, ClerkRequestError>) =>
	effect.pipe(
		Effect.catchIf(
			(e) => e.status === 404,
			() => Effect.succeed<ReadonlyArray<A>>([]),
		),
	)

/** Best-effort undo of a Clerk object Maple failed to record; a failure is logged, never raised. */
export const undo = (what: string, effect: Effect.Effect<void, ClerkRequestError>) =>
	effect.pipe(
		Effect.tapError((error) =>
			Effect.logError(`Could not undo the Clerk ${what} Maple failed to record`).pipe(
				Effect.annotateLogs({ error: error.message }),
			),
		),
		Effect.ignore,
	)

/** Lower-cased, trimmed, no trailing dot, so `Acme.com.` and `acme.com` are one domain. */
export const normalizeDomain = (raw: string): string => Str.replace(/\.$/, "")(Str.toLowerCase(Str.trim(raw)))

export const challengeRecordName = (domain: string) => `${SSO_CHALLENGE_RECORD_PREFIX}.${domain}`

/** Clerk's typed failure as what the settings page can act on; Clerk's 4xx text is user-facing. */
export const fromClerk = (error: ClerkRequestError): SsoWriteError => {
	switch (error.status) {
		case 400:
		case 422:
			return new EnterpriseSsoInvalidError({ message: error.message })
		case 409:
			return new EnterpriseSsoConflictError({ message: error.message })
		case 404:
			return new EnterpriseSsoNotFoundError({ message: error.message })
		default:
			return new EnterpriseSsoUnavailableError({ message: `Clerk: ${error.message}` })
	}
}

export const unavailable = (error: ClerkRequestError) =>
	new EnterpriseSsoUnavailableError({ message: `Clerk: ${error.message}` })

/** Okta and Entra get Clerk's guided SCIM flavour; everything else pushes as a custom SCIM 2.0 client. */
export const directoryProviderFor = (provider: string): "okta" | "entra" | "custom" =>
	provider === "saml_okta" ? "okta" : provider === "saml_microsoft" ? "entra" : "custom"

export const toDomainDocument = (row: OrgSsoDomainRow) =>
	new SsoDomainDocument({
		domain: row.domain,
		status: row.status,
		recordName: challengeRecordName(row.domain),
		recordValue: row.challenge,
		verifiedAt: row.verifiedAt === null ? null : iso(row.verifiedAt),
	})

export const toDirectoryDocument = (d: ClerkSsoDirectory) =>
	new ScimDirectoryDocument({
		endpointUrl: d.endpoint_url,
		enabled: d.enabled,
		paused: d.paused,
		createdAt: iso(d.created_at),
	})
