import * as Clerk from "@distilled.cloud/clerk"
import { EdgeCacheService } from "@maple/cache"
import { membershipGrants, type VerifiedOrgMembership } from "@maple/auth"
import { AuthorizationUnavailableError, OrgId, RoleName, UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { Env } from "@maple/backend-platform/Env"
import { clerkModeApi } from "@maple/auth"

export interface CurrentMembership {
	readonly id: string
	readonly grants: Policy.Grants
	/** On a custom role: `grants` are the codes stored on the membership, not checked against the role. */
	readonly isCustom?: boolean
	readonly namespaces?: ReadonlyArray<string> | undefined
}

export interface OrgMembershipServiceApi {
	/**
	 * Whether this deployment has a membership directory at all. `none` is self-hosted mode, where
	 * `verify` can never answer: a caller must not read that as a lookup that failed.
	 */
	readonly directory: "clerk" | "none"
	/**
	 * Is `userId` a member of `orgId`, and with what role (and, for `org:custom`, which permissions)?
	 *
	 * `Option.none()` is a definite no. A failure is "could not find out": the
	 * caller must reject the request, never fall back to the credential's own
	 * organization: a Clerk blip would otherwise render one org's incidents under
	 * another org's name.
	 */
	readonly verify: (
		userId: UserId,
		orgId: OrgId,
	) => Effect.Effect<Option.Option<VerifiedOrgMembership>, AuthorizationUnavailableError>
	/**
	 * What every member of `orgId` holds now, by user. One uncached Clerk call per 100 members: for
	 * a sweep that would otherwise ask once per member.
	 */
	readonly orgGrants: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyMap<UserId, Policy.Grants>, AuthorizationUnavailableError>
	/**
	 * `userId`'s membership in `orgId` as Clerk holds it now, uncached: its id and what it grants.
	 * None when there is none, or one Maple cannot model. A rejoin gets a new id.
	 */
	readonly currentMembership: (
		userId: UserId,
		orgId: OrgId,
	) => Effect.Effect<Option.Option<CurrentMembership>, AuthorizationUnavailableError>
}

/**
 * Membership lookups are keyed by **user**, never by (user, org).
 *
 * The org in the key would be attacker-controlled (it arrives in a request
 * header), so a per-pair cache turns the header into a Clerk-request amplifier:
 * rotate the value and every request misses and dials out. Caching the whole
 * membership set per user means header rotation costs zero extra outbound
 * calls, and negative answers come for free.
 */
export const ORG_MEMBERSHIP_CACHE_BUCKET = "org-membership"

/**
 * How long a membership answer is trusted, in two tiers.
 *
 * **The shared TTL is the revocation lag**: for up to five minutes after being
 * removed from an organization, a user can still select it with the header.
 * That is a deliberate, tunable number and it is strictly tighter than nothing,
 * but it is looser than the token path, where Clerk session tokens last ~60s.
 * If it ever needs to be tighter, lower it; the traffic here is widget refreshes
 * and the extra Clerk volume is small. Do not "fix" it by removing the cache:
 * this read sits in auth, in front of every request that carries the header.
 *
 * The Clerk webhook on `organizationMembership.created`/`.deleted`/`.updated` closes
 * the window from the other side: `MembershipRevocationService` invalidates
 * `{ bucket, key: userId }` and drops the memo. These TTLs remain the ceiling
 * for the case where the webhook is missed or delayed.
 */
const MEMBERSHIP_MEMO_TTL_MS = 60_000
const MEMBERSHIP_CACHE_TTL_SECONDS = 300

/**
 * Well above the service default (40ms). That deadline's premise is that
 * abandoning a read is cheap because `compute` was going to open a connection
 * anyway; here `compute` is a round-trip to Clerk, which is exactly the case
 * `readTimeoutMs` exists for.
 */
const MEMBERSHIP_CACHE_READ_TIMEOUT_MS = 200

const MEMBERSHIP_PAGE_SIZE = 100
/** 500 organizations. Past that, `truncated` sends the miss to a pair lookup. */
const MEMBERSHIP_MAX_PAGES = 5

const CachedMemberships = Schema.Struct({
	memberships: Schema.Array(
		Schema.Struct({
			orgId: OrgId,
			role: RoleName,
			// An `org:custom` membership's permission codes, from its public metadata.
			permissionCodes: Schema.optionalKey(Schema.Array(Schema.Int)),
			// The namespaces that membership is limited to, when its role names some.
			namespaces: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	),
	truncated: Schema.Boolean,
})
type CachedMembership = CachedMemberships["memberships"][number]
type CachedMemberships = typeof CachedMemberships.Type

interface MemoEntry {
	readonly value: CachedMemberships
	readonly freshUntil: number
}

// Per-isolate tier. A warm isolate answers with zero network; the shared tier
// behind it is what keeps Clerk out of the path across isolates.
const membershipMemo = new Map<string, MemoEntry>()

/**
 * Drop one user's memoized memberships. The shared tier is evicted through
 * `edgeCache.invalidate`, but the per-isolate memo answers with zero network
 * and would otherwise keep serving a removed member for up to a minute.
 * Only the isolate that handles the webhook is reached; the shared eviction
 * is what bounds the rest.
 */
export const forgetMembershipMemo = (userId: UserId): void => {
	membershipMemo.delete(userId)
}

const decodeOrgIdOption = Schema.decodeUnknownOption(OrgId)
const decodeRoleNameOption = Schema.decodeUnknownOption(RoleName)
const decodeUserIdOption = Schema.decodeUnknownOption(UserId)

const unavailable = (cause: unknown) =>
	new AuthorizationUnavailableError({
		message: `Could not verify organization membership: ${cause instanceof Error ? cause.message : String(cause)}`,
	})

/** One page of memberships, as much of it as Maple can model. */
export interface ClerkMembershipRow {
	readonly organization: { readonly id: string }
	readonly role: string
	readonly public_metadata?: unknown
}

/** Decodes one membership row; `None` for anything Maple cannot model. */
const decodeMembershipRow = (row: ClerkMembershipRow): Option.Option<CachedMembership> =>
	Option.map(
		Option.all({ orgId: decodeOrgIdOption(row.organization.id), role: decodeRoleNameOption(row.role) }),
		(membership): CachedMembership =>
			membership.role === Policy.CUSTOM_ROLE_CLERK_KEY
				? Option.match(Policy.membershipRoleFromMetadata(row.public_metadata), {
						onNone: () => ({ ...membership, permissionCodes: [] }),
						onSome: (role) =>
							role.namespaces === undefined
								? { ...membership, permissionCodes: role.permissions }
								: {
										...membership,
										permissionCodes: role.permissions,
										namespaces: role.namespaces,
									},
					})
				: membership,
	)

const toVerified = (membership: CachedMembership): VerifiedOrgMembership => ({
	orgId: membership.orgId,
	role: membership.role,
	customPermissions: Policy.decodeCustomPermissions(membership.permissionCodes ?? []),
	customNamespaces: membership.namespaces ?? [],
})

/**
 * Pages a user's memberships and decodes them, with the fetch injected so the
 * paging, the truncation flag and the drop-what-we-cannot-model rule are
 * testable without a Clerk client.
 */
export const collectMemberships = Effect.fnUntraced(function* (
	listPage: (
		offset: number,
	) => Effect.Effect<ReadonlyArray<ClerkMembershipRow>, AuthorizationUnavailableError>,
) {
	const pages = yield* Stream.paginate(0, (page: number) =>
		listPage(Num.multiply(page, MEMBERSHIP_PAGE_SIZE)).pipe(
			Effect.map((rows) => {
				const next = Num.increment(page)
				const full = rows.length >= MEMBERSHIP_PAGE_SIZE
				const truncated = full && next >= MEMBERSHIP_MAX_PAGES
				return [
					[{ rows, truncated }],
					full && !truncated ? Option.some(next) : Option.none<number>(),
				] as const
			}),
		),
	).pipe(Stream.runCollect)

	const rows = Arr.flatMap(pages, (page) => page.rows)
	const truncated = Arr.some(pages, (page) => page.truncated)
	// A Clerk role Maple does not model must not 500 an unrelated request:
	// it simply is not a membership we can act on. Counted so the span says
	// it happened rather than the count quietly disagreeing with Clerk.
	const memberships = Arr.getSomes(Arr.map(rows, decodeMembershipRow))
	const undecodable = Num.subtract(rows.length, memberships.length)

	yield* Effect.annotateCurrentSpan({
		"maple.auth.membership.count": memberships.length,
		"maple.auth.membership.truncated": truncated,
		"maple.auth.membership.undecodable": undecodable,
	})
	return { memberships, truncated } satisfies CachedMemberships
})

const make = Effect.gen(function* () {
	const env = yield* Env
	const edgeCache = yield* EdgeCacheService

	const clerk = clerkModeApi(env) ?? null

	const listFromClerk = (userId: UserId) =>
		collectMemberships((offset) => {
			if (clerk === null) return Effect.fail(unavailable("Clerk is not configured"))
			return clerk
				.run(
					Clerk.usersGetOrganizationMemberships({
						user_id: userId,
						limit: MEMBERSHIP_PAGE_SIZE,
						offset,
					}),
				)
				.pipe(Effect.mapBoth({ onSuccess: (response) => response.data, onFailure: unavailable }))
		})

	const readShared = (userId: UserId) =>
		edgeCache
			.getOrCompute(
				{
					bucket: ORG_MEMBERSHIP_CACHE_BUCKET,
					key: userId,
					ttlSeconds: MEMBERSHIP_CACHE_TTL_SECONDS,
					schema: CachedMemberships,
					readTimeoutMs: MEMBERSHIP_CACHE_READ_TIMEOUT_MS,
				},
				listFromClerk(userId),
			)
			.pipe(Effect.map((result) => result.value))

	const load = Effect.fn("OrgMembershipService.load")(function* (userId: UserId) {
		const now = yield* Clock.currentTimeMillis
		const memo = membershipMemo.get(userId)
		if (memo && now < memo.freshUntil) {
			yield* Effect.annotateCurrentSpan("cache.status", "memo")
			return memo.value
		}

		// Only successes are memoized. A Clerk failure is not a membership answer,
		// and caching it would turn one outage into a fixed window of wrong 403s.
		const value = yield* readShared(userId)
		membershipMemo.set(userId, { value, freshUntil: Num.sum(now, MEMBERSHIP_MEMO_TTL_MS) })
		return value
	})

	/**
	 * The precise question, for the one case the per-user set cannot answer: a
	 * user in more organizations than we page through. Without it, a pathological
	 * account would be told it is not a member of an org it is in.
	 */
	const verifyPair = Effect.fn("OrgMembershipService.verifyPair")(function* (userId: UserId, orgId: OrgId) {
		if (clerk === null) return yield* unavailable("Clerk is not configured")
		const response = yield* clerk
			.run(Clerk.listOrganizationMemberships({ organization_id: orgId, user_id: [userId], limit: 1 }))
			.pipe(Effect.mapError(unavailable))

		const membership = response.data[0]
		if (membership === undefined) return Option.none<VerifiedOrgMembership>()
		return Option.map(decodeMembershipRow(membership), toVerified)
	})

	const verify = Effect.fn("OrgMembershipService.verify")(function* (userId: UserId, orgId: OrgId) {
		yield* Effect.annotateCurrentSpan({ "tenant.userId": userId, "tenant.requestedOrgId": orgId })
		const { memberships, truncated } = yield* load(userId)
		const found = Arr.findFirst(memberships, (membership) => membership.orgId === orgId)
		if (Option.isSome(found)) return Option.some(toVerified(found.value))
		if (!truncated) return Option.none<VerifiedOrgMembership>()
		return yield* verifyPair(userId, orgId)
	})

	const orgGrants = Effect.fn("OrgMembershipService.orgGrants")(function* (orgId: OrgId) {
		yield* Effect.annotateCurrentSpan({ orgId })
		if (clerk === null) return yield* unavailable("Clerk is not configured")
		const rows = yield* Stream.paginate(0, (offset: number) =>
			clerk
				.run(
					Clerk.listOrganizationMemberships({
						organization_id: orgId,
						limit: MEMBERSHIP_PAGE_SIZE,
						offset,
					}),
				)
				.pipe(
					Effect.mapBoth({
						onFailure: unavailable,
						onSuccess: (page) => {
							const next = Num.sum(offset, page.data.length)
							const done = next >= page.total_count || page.data.length === 0
							return [page.data, done ? Option.none<number>() : Option.some(next)] as const
						},
					}),
				),
		).pipe(Stream.runCollect)
		return new Map(
			Arr.getSomes(
				Arr.map(rows, (row) =>
					Option.all([
						decodeUserIdOption(row.public_user_data?.user_id),
						Option.map(decodeMembershipRow(row), (membership) =>
							membershipGrants(toVerified(membership)),
						),
					]),
				),
			),
		)
	})

	const currentMembership = Effect.fn("OrgMembershipService.currentMembership")(function* (
		userId: UserId,
		orgId: OrgId,
	) {
		if (clerk === null) return yield* unavailable("Clerk is not configured")
		const response = yield* clerk
			.run(Clerk.listOrganizationMemberships({ organization_id: orgId, user_id: [userId], limit: 1 }))
			.pipe(Effect.mapError(unavailable))
		return Option.flatMap(Arr.head(response.data), (row) =>
			Option.map(decodeMembershipRow(row), (membership): CurrentMembership => ({
				id: row.id,
				grants: membershipGrants(toVerified(membership)),
				isCustom: membership.role === Policy.CUSTOM_ROLE_CLERK_KEY,
				...Option.match(Option.fromUndefinedOr(membership.namespaces), {
					onNone: () => undefined,
					onSome: (namespaces) => ({ namespaces }),
				}),
			})),
		)
	})

	// The auth mode decides it, as `clerkModeApi` does: Clerk mode missing its keys is a broken
	// directory, not an absent one.
	const directory = Str.toLowerCase(env.MAPLE_AUTH_MODE) === "clerk" ? "clerk" : "none"
	return { directory, verify, orgGrants, currentMembership } satisfies OrgMembershipServiceApi
})

export class OrgMembershipService extends Context.Service<OrgMembershipService, OrgMembershipServiceApi>()(
	"@maple/backend/services/auth/OrgMembershipService",
	{ make },
) {
	static readonly layer = Layer.effect(this, this.make)
}
