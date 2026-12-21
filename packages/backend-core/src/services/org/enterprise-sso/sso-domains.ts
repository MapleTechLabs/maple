import {
	EnterpriseSsoConflictError,
	EnterpriseSsoDomainProofError,
	EnterpriseSsoInvalidError,
	EnterpriseSsoNotFoundError,
	EnterpriseSsoUnavailableError,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgSsoDomains, type OrgSsoConnectionRow, type OrgSsoDomainRow } from "@maple/db/tables"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import type { DnsTxtResolver } from "@maple/backend-platform/DnsTxtResolver"
import type { ClerkSsoGateway } from "./ClerkSsoGateway"
import {
	challengeRecordName,
	fromClerk,
	isDomainName,
	normalizeDomain,
	orMissing,
	type AddOn,
	type EnterpriseSsoServiceApi,
	type SsoWriteError,
} from "./sso-shared"
import { Array as Arr, Clock, Effect, Option } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Hex from "effect/encoding/Hex"

/** The identity provider's domain record a verify uses, and whether that verify created it. */
interface ProviderRecord {
	readonly id: string
	readonly owned: boolean
}

/** Owns DNS challenges and the corresponding Clerk records, including cleanup after a race. */
export const makeSsoDomains = ({
	dbExecute,
	clerk,
	dns,
	requireEntitled,
	get,
	loadDomains,
	loadConnectionRow,
}: {
	readonly dbExecute: ReturnType<typeof makeDbExecute<EnterpriseSsoUnavailableError>>
	readonly clerk: typeof ClerkSsoGateway.Service
	readonly dns: typeof DnsTxtResolver.Service
	readonly requireEntitled: (orgId: OrgId, addOn: AddOn) => Effect.Effect<void, SsoWriteError>
	readonly get: EnterpriseSsoServiceApi["get"]
	readonly loadDomains: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<OrgSsoDomainRow>, EnterpriseSsoUnavailableError>
	readonly loadConnectionRow: (
		orgId: OrgId,
	) => Effect.Effect<Option.Option<OrgSsoConnectionRow>, EnterpriseSsoUnavailableError>
}) => {
	const addDomain = Effect.fn("EnterpriseSsoService.addDomain")(function* (
		orgId: OrgId,
		userId: UserId,
		raw: string,
	) {
		yield* requireEntitled(orgId, "sso")
		const domain = normalizeDomain(raw)
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.domain": domain })
		if (!isDomainName(domain)) {
			return yield* new EnterpriseSsoInvalidError({
				message: `"${raw}" is not a domain name, e.g. acme.com.`,
			})
		}
		const now = yield* Clock.currentTimeMillis
		const bytes = yield* Effect.sync(() => SecureRandom.randomBytesUnsafe(16))
		const challenge = `maple-domain-verification=${Hex.encode(bytes)}`
		const inserted = yield* dbExecute((db) =>
			db.run(
				PG.insertInto(OrgSsoDomains)
					.values({
						orgId,
						domain,
						challenge,
						status: "pending",
						clerkDomainId: null,
						verifiedAt: null,
						createdAt: now,
						createdBy: userId,
					})
					.onConflictDoNothing()
					.returning("domain"),
			),
		)
		// Re-adding keeps the existing challenge; it is not a change, so it is refused, not audited.
		if (inserted.length === 0) {
			return yield* new EnterpriseSsoConflictError({ message: `${domain} is already added.` })
		}
		return yield* get(orgId)
	})

	const requireDomainRow = (orgId: OrgId, domain: string) =>
		loadDomains(orgId).pipe(
			Effect.flatMap((rows) => {
				const row = Option.getOrUndefined(Arr.findFirst(rows, (r) => r.domain === domain))
				return row === undefined
					? Effect.fail(
							new EnterpriseSsoNotFoundError({
								message: `${domain} is not one of this organization's SSO domains.`,
							}),
						)
					: Effect.succeed(row)
			}),
		)

	const verifyDomain = Effect.fn("EnterpriseSsoService.verifyDomain")(function* (
		orgId: OrgId,
		raw: string,
	) {
		yield* requireEntitled(orgId, "sso")
		const domain = normalizeDomain(raw)
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.domain": domain })
		const row = yield* requireDomainRow(orgId, domain)
		if (row.status === "verified") return yield* get(orgId)
		const values = yield* dns.lookupTxt(challengeRecordName(domain)).pipe(
			Effect.mapError(
				(error) =>
					new EnterpriseSsoUnavailableError({
						message: `DNS lookup failed: ${error.message}`,
					}),
			),
		)
		yield* Effect.annotateCurrentSpan({ "maple.sso.txt_records": values.length })
		if (!values.includes(row.challenge)) {
			return yield* new EnterpriseSsoInvalidError({
				message: `No matching TXT record at ${challengeRecordName(domain)} yet. DNS changes can take a few minutes to appear.`,
			})
		}
		const ensured = yield* clerk.ensureOrgDomain(orgId, domain).pipe(Effect.mapError(fromClerk))
		// A retry that finds the record this row's earlier verify created still owns it.
		const record: ProviderRecord = {
			id: ensured.id,
			owned: ensured.created || (row.clerkDomainOwned && row.clerkDomainId === ensured.id),
		}
		// Recorded before the ownership step, so a removal from here on finds and deletes it.
		if (!(yield* stampDomain(orgId, domain, row.challenge, record, {}))) {
			return yield* get(orgId)
		}
		yield* clerk.verifyOrgDomainOwnership(orgId, record.id).pipe(Effect.mapError(fromClerk))
		const now = yield* Clock.currentTimeMillis
		yield* stampDomain(orgId, domain, row.challenge, record, {
			status: "verified",
			verifiedAt: now,
		})
		return yield* get(orgId)
	})

	/** Deletes the identity provider's domain record; one already gone counts as deleted. */
	const deleteProviderDomain = (orgId: OrgId, clerkDomainId: string) =>
		clerk.deleteOrgDomain(orgId, clerkDomainId).pipe(
			Effect.catchIf(
				(e) => e.status === 404,
				() => Effect.void,
			),
		)

	/**
	 * Best-effort delete of an owned provider record no row of the domain holds. A verify that
	 * takes the record during the delete has its row reset to pending, never left on a dead record.
	 */
	const releaseProviderDomain = Effect.fn("EnterpriseSsoService.releaseProviderDomain")(function* (
		orgId: OrgId,
		domain: string,
		clerkDomainId: string,
	) {
		const rows = yield* loadDomains(orgId)
		if (Arr.some(rows, (r) => r.domain === domain && r.clerkDomainId === clerkDomainId)) {
			// The row that took it (as reused) inherits the claim, so its removal deletes it.
			yield* dbExecute((db) =>
				db.run(
					PG.update(OrgSsoDomains)
						.set({ clerkDomainOwned: true })
						.where(($) => [
							$.orgId.eq(orgId),
							$.domain.eq(domain),
							$.clerkDomainId.eq(clerkDomainId),
						]),
				),
			)
			return
		}
		const gone = yield* deleteProviderDomain(orgId, clerkDomainId).pipe(
			Effect.as(true),
			Effect.tapError((error) =>
				Effect.logError("Could not delete the identity provider's domain record").pipe(
					Effect.annotateLogs({ error: error.message }),
				),
			),
			Effect.orElseSucceed(() => false),
		)
		if (!gone) return
		yield* dbExecute((db) =>
			db.run(
				PG.update(OrgSsoDomains)
					.set({
						status: "pending",
						clerkDomainId: null,
						clerkDomainOwned: false,
						verifiedAt: null,
					})
					.where(($) => [
						$.orgId.eq(orgId),
						$.domain.eq(domain),
						$.clerkDomainId.eq(clerkDomainId),
					]),
			),
		)
	})

	/**
	 * Stamps the row whose challenge was checked. A miss means it was removed, re-added or
	 * verified meanwhile, so an owned provider record made for it is released.
	 */
	const stampDomain = Effect.fn("EnterpriseSsoService.stampDomain")(function* (
		orgId: OrgId,
		domain: string,
		challenge: string,
		record: ProviderRecord,
		set: { readonly status?: "verified"; readonly verifiedAt?: number },
	) {
		const verifying = set.status === "verified"
		// A reused record marks the row unowned only when it held a different one, so a
		// concurrent verify of the same row that created the record keeps its claim.
		if (!record.owned && !verifying) {
			yield* dbExecute((db) =>
				db.run(
					PG.update(OrgSsoDomains)
						.set({ clerkDomainId: record.id, clerkDomainOwned: false })
						.where(($) => [
							$.orgId.eq(orgId),
							$.domain.eq(domain),
							$.challenge.eq(challenge),
							$.status.eq("pending"),
							PG.or($.clerkDomainId.isNull(), $.clerkDomainId.neq(record.id)),
						]),
				),
			)
		}
		const values: typeof set & { readonly clerkDomainId: string; clerkDomainOwned?: true } = {
			...set,
			clerkDomainId: record.id,
		}
		if (record.owned) values.clerkDomainOwned = true
		const stamped = yield* dbExecute((db) =>
			db.run(
				PG.update(OrgSsoDomains)
					.set(values)
					.where(($) => [
						$.orgId.eq(orgId),
						$.domain.eq(domain),
						$.challenge.eq(challenge),
						// Verified only while the row still holds the record proven, not one a release
						// reset; the first stamp never rewrites a row a concurrent verify finished.
						verifying ? $.clerkDomainId.eq(record.id) : $.status.eq("pending"),
					])
					.returning("domain"),
			),
		)
		if (stamped.length > 0) return true
		yield* Effect.annotateCurrentSpan({ "maple.sso.domain_stamp_missed": true })
		if (record.owned) yield* releaseProviderDomain(orgId, domain, record.id)
		return false
	})

	const removeDomain = Effect.fn("EnterpriseSsoService.removeDomain")(function* (
		orgId: OrgId,
		raw: string,
	) {
		const domain = normalizeDomain(raw)
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.domain": domain })
		const existing = yield* requireDomainRow(orgId, domain)
		const row = yield* loadConnectionRow(orgId)
		if (Option.isSome(row)) {
			const connection = yield* orMissing(clerk.getConnection(row.value.clerkConnectionId)).pipe(
				Effect.mapError(fromClerk),
			)
			// A connection already gone in Clerk holds no domain.
			if (Option.isSome(connection) && Arr.contains(connection.value.domains, domain)) {
				return yield* new EnterpriseSsoConflictError({
					message: `${domain} is used by the identity provider connection. Remove it there first.`,
				})
			}
		}
		// A verify can bind a new record mid-removal; the row is then read and removed again.
		const changed = yield* removeDomainRow(orgId, domain, existing)
		if (Option.isNone(changed)) return yield* get(orgId)
		const stillChanged = yield* removeDomainRow(orgId, domain, changed.value)
		if (Option.isSome(stillChanged)) {
			return yield* new EnterpriseSsoConflictError({
				message: `${domain} is being verified. Try removing it again in a few seconds.`,
			})
		}
		return yield* get(orgId)
	})

	/**
	 * Deletes the row read, with its owned provider record. Returns the row again when a verify
	 * changed its record in between, so nothing it holds is dropped without a retry.
	 */
	const removeDomainRow = Effect.fn("EnterpriseSsoService.removeDomainRow")(function* (
		orgId: OrgId,
		domain: string,
		existing: OrgSsoDomainRow,
	) {
		// Only a record SSO created is deleted; one the Domains tab added stays with the org.
		// It goes first: if the row delete then fails, a retry still has its id.
		const ownedId = existing.clerkDomainOwned ? existing.clerkDomainId : null
		if (ownedId !== null) {
			yield* deleteProviderDomain(orgId, ownedId).pipe(Effect.mapError(fromClerk))
			// A re-added row that reused the record during the delete goes back to pending.
			yield* dbExecute((db) =>
				db.run(
					PG.update(OrgSsoDomains)
						.set({
							status: "pending",
							clerkDomainId: null,
							clerkDomainOwned: false,
							verifiedAt: null,
						})
						.where(($) => [
							$.orgId.eq(orgId),
							$.domain.eq(domain),
							$.clerkDomainId.eq(ownedId),
							$.challenge.neq(existing.challenge),
						]),
				),
			)
		}
		// The challenge pins the row that was read; a re-added replacement is left alone.
		const deleted = yield* dbExecute((db) =>
			db.run(
				PG.deleteFrom(OrgSsoDomains)
					.where(($) => [
						$.orgId.eq(orgId),
						$.domain.eq(domain),
						$.challenge.eq(existing.challenge),
						existing.clerkDomainId === null
							? $.clerkDomainId.isNull()
							: $.clerkDomainId.eq(existing.clerkDomainId),
						$.clerkDomainOwned.eq(existing.clerkDomainOwned),
					])
					.returning("domain"),
			),
		)
		if (deleted.length > 0) return Option.none<OrgSsoDomainRow>()
		yield* Effect.annotateCurrentSpan({ "maple.sso.domain_changed_during_removal": true })
		const rows = yield* loadDomains(orgId)
		return Arr.findFirst(rows, (r) => r.domain === domain && r.challenge === existing.challenge)
	})

	/**
	 * Reads each domain's ownership record again. A domain proven once can change hands, so the
	 * proof is checked whenever a connection starts to route the domain's sign-ins.
	 */
	const requireDomainProof = Effect.fn("EnterpriseSsoService.requireDomainProof")(function* (
		orgId: OrgId,
		domains: ReadonlyArray<string>,
	) {
		yield* Effect.annotateCurrentSpan({ "maple.sso.domains_rechecked": domains.length })
		if (domains.length === 0) return
		const rows = yield* loadDomains(orgId)
		yield* Effect.forEach(
			Arr.dedupe(Arr.map(domains, normalizeDomain)),
			(domain): Effect.Effect<void, SsoWriteError> => {
				const row = Arr.findFirst(rows, (r) => r.domain === domain && r.status === "verified")
				if (Option.isNone(row)) {
					return Effect.fail(
						new EnterpriseSsoInvalidError({
							message: `Verify ${domain} before using it for SSO.`,
						}),
					)
				}
				const recordName = challengeRecordName(domain)
				const recordValue = row.value.challenge
				return dns.lookupTxt(recordName).pipe(
					// Fails closed: an unanswered lookup is not a proof.
					Effect.mapError(
						(error) =>
							new EnterpriseSsoUnavailableError({
								message: `Could not check the DNS record for ${domain}. Try again in a few seconds.`,
								cause: error.message,
							}),
					),
					Effect.flatMap((values) =>
						values.includes(recordValue)
							? Effect.void
							: Effect.fail(
									new EnterpriseSsoDomainProofError({
										message: `The DNS record that proves ${domain} is yours is no longer published. Add a TXT record named ${recordName} with the value ${recordValue}, then try again.`,
										domain,
										recordName,
										recordValue,
									}),
								),
					),
				)
			},
			{ concurrency: 5, discard: true },
		)
	})

	return { addDomain, verifyDomain, removeDomain, requireDomainProof }
}
