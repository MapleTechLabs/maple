import {
	EnterpriseSsoConflictError,
	EnterpriseSsoDocument,
	EnterpriseSsoInvalidError,
	EnterpriseSsoNotFoundError,
	EnterpriseSsoUnavailableError,
	ScimTokenIssued,
	type OrgId,
} from "@maple/domain/http"
import type { OrgSsoConnectionRow, OrgSsoDomainRow } from "@maple/db/tables"
import type { ClerkSsoDirectory, ClerkSsoGateway } from "./ClerkSsoGateway"
import {
	byDomain,
	directoryProviderFor,
	fromClerk,
	toDirectoryDocument,
	toDomainDocument,
	undo,
	type EnterpriseSsoServiceApi,
	type SsoWriteError,
} from "./sso-shared"
import { Array as Arr, Effect, Option } from "effect"

/** Owns the Clerk directory lifecycle and one-time token response. The connection
 * owner reconciles stale bindings and atomically claims the matching empty slot. */
export const makeScimDirectoryLifecycle = ({
	clerk,
	requireClerk,
	requireScim,
	reconcileRow,
	requireDirectory,
	claimDirectory,
	touch,
	dropDirectory,
	get,
	loadDomains,
}: {
	readonly clerk: Pick<
		typeof ClerkSsoGateway.Service,
		"getConnection" | "createDirectory" | "deleteDirectory" | "rotateDirectoryKey" | "updateDirectory"
	>
	readonly requireClerk: Effect.Effect<void, EnterpriseSsoInvalidError>
	readonly requireScim: (orgId: OrgId) => Effect.Effect<void, SsoWriteError>
	readonly reconcileRow: (orgId: OrgId) => Effect.Effect<Option.Option<OrgSsoConnectionRow>, SsoWriteError>
	readonly requireDirectory: (orgId: OrgId) => Effect.Effect<string, SsoWriteError>
	readonly claimDirectory: (
		orgId: OrgId,
		connectionId: string,
		directoryId: string,
	) => Effect.Effect<boolean, EnterpriseSsoUnavailableError>
	readonly touch: (orgId: OrgId) => Effect.Effect<unknown, EnterpriseSsoUnavailableError>
	readonly dropDirectory: (orgId: OrgId, directoryId: string) => Effect.Effect<unknown, SsoWriteError>
	readonly get: EnterpriseSsoServiceApi["get"]
	readonly loadDomains: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<OrgSsoDomainRow>, EnterpriseSsoUnavailableError>
}) => {
	const issued = (orgId: OrgId, directory: ClerkSsoDirectory) =>
		Effect.gen(function* () {
			const token = directory.api_key
			if (token === undefined || token === null || token === "") {
				return yield* new EnterpriseSsoUnavailableError({
					message: "Clerk returned no SCIM token",
				})
			}
			// The token exists only in this response, so a failed refresh must not swallow it.
			const document = yield* get(orgId).pipe(
				Effect.catch((error) =>
					Effect.logWarning("SSO document refresh failed after issuing a SCIM token").pipe(
						Effect.annotateLogs({ orgId, error: error.message }),
						Effect.andThen(loadDomains(orgId)),
						Effect.orElseSucceed(() => []),
						Effect.map(
							(domains) =>
								new EnterpriseSsoDocument({
									ssoEntitled: true,
									scimEntitled: true,
									domains: Arr.sort(Arr.map(domains, toDomainDocument), byDomain),
									connection: null,
									directory: toDirectoryDocument(directory),
									roleMappings: [],
									groups: [],
									bypassUsers: [],
								}),
						),
					),
				),
			)
			// The token's own directory, even if a refresh raced a replacement.
			return new ScimTokenIssued({
				document: new EnterpriseSsoDocument({
					...document,
					directory: toDirectoryDocument(directory),
				}),
				token,
			})
		})

	const createDirectory = Effect.fn("EnterpriseSsoService.createDirectory")(function* (orgId: OrgId) {
		yield* requireScim(orgId)
		yield* Effect.annotateCurrentSpan({ orgId })
		const reconciled = yield* reconcileRow(orgId)
		if (Option.isNone(reconciled)) {
			return yield* new EnterpriseSsoNotFoundError({
				message: "Connect an identity provider first.",
			})
		}
		const row = reconciled.value
		if (row.clerkDirectoryId !== null) {
			return yield* new EnterpriseSsoConflictError({
				message: "SCIM provisioning is already set up. Rotate its token to get a new one.",
			})
		}
		const connection = yield* clerk.getConnection(row.clerkConnectionId).pipe(Effect.mapError(fromClerk))
		const directory = yield* Effect.uninterruptible(
			Effect.gen(function* () {
				const created = yield* clerk
					.createDirectory(row.clerkConnectionId, directoryProviderFor(connection.provider))
					.pipe(Effect.mapError(fromClerk))
				const dropCreated = undo("directory", clerk.deleteDirectory(created.id))
				const claimed = yield* claimDirectory(orgId, row.clerkConnectionId, created.id).pipe(
					Effect.onError(() => dropCreated),
				)
				if (!claimed) {
					yield* dropCreated
					return yield* new EnterpriseSsoConflictError({
						message: "SCIM provisioning is already set up. Rotate its token to get a new one.",
					})
				}
				return created
			}),
		)
		return yield* issued(orgId, directory)
	})

	const rotateDirectoryToken = Effect.fn("EnterpriseSsoService.rotateDirectoryToken")(function* (
		orgId: OrgId,
	) {
		// No add-on check: a leaked token must be replaceable after the plan ends.
		yield* requireClerk
		yield* Effect.annotateCurrentSpan({ orgId })
		const directoryId = yield* requireDirectory(orgId)
		const directory = yield* clerk.rotateDirectoryKey(directoryId).pipe(Effect.mapError(fromClerk))
		// The old key is already retiring: a failed timestamp write must not swallow the new one.
		yield* touch(orgId).pipe(
			Effect.catch((error) =>
				Effect.logWarning("SSO timestamp update failed after rotating a SCIM token").pipe(
					Effect.annotateLogs({ orgId, error: error.message }),
				),
			),
		)
		return yield* issued(orgId, directory)
	})

	const setDirectoryState = Effect.fn("EnterpriseSsoService.setDirectoryState")(function* (
		orgId: OrgId,
		paused: boolean,
	) {
		if (!paused) yield* requireScim(orgId)
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.directory_paused": paused })
		const directoryId = yield* requireDirectory(orgId)
		yield* clerk.updateDirectory(directoryId, { paused }).pipe(Effect.mapError(fromClerk))
		yield* touch(orgId)
		return yield* get(orgId)
	})

	const deleteDirectory = Effect.fn("EnterpriseSsoService.deleteDirectory")(function* (orgId: OrgId) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const directoryId = yield* requireDirectory(orgId)
		yield* dropDirectory(orgId, directoryId)
		return yield* get(orgId)
	})

	return { createDirectory, rotateDirectoryToken, setDirectoryState, deleteDirectory }
}
