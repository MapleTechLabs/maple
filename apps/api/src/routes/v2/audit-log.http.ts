import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import { ActorId, ApiKeyId, AuditLogEntryId, OrgId, UserId } from "@maple/primitives"
import {
	decodeOffsetCursor,
	decodePublicId,
	encodePublicId,
	LIST_LIMIT_DEFAULT,
	MapleApiV2,
	PublicIdPrefixes,
	timestamp,
	V2InsufficientPermissions,
	V2ParameterInvalid,
} from "@maple/domain/http/v2"
import type { V2AuditLogEntry } from "@maple/domain/http/v2"
import type { AuditLogEntry } from "@maple/backend-core/audit/audit-event"
import { Number as Num, Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { Base64Url } from "effect/encoding"
import { orgMemberDirectory } from "@/routes/org-member-directory"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import * as Policy from "@maple/domain/policy"
import type { AuditLogListFilters } from "@maple/backend-core/audit/AuditLogService"
import { timestampMs } from "@maple/backend-platform/time"

const decodeApiKeyIdOption = Schema.decodeUnknownOption(ApiKeyId)
const decodeActorIdOption = Schema.decodeUnknownOption(ActorId)
const decodeUserIdOption = Schema.decodeUnknownOption(UserId)

/** Maximum legacy offset depth; keyset cursors (`alogc_…`) page arbitrarily deep in O(log N). */
export const MAX_AUDIT_LOG_OFFSET = 10_000

const AUDIT_LOG_CURSOR_PREFIX = "alogc_"
const MAX_DATE_MS = 8_640_000_000_000_000

const AuditLogCursorPartsJson = Schema.fromJsonString(
	Schema.Tuple([
		Schema.Number.check(
			Schema.isInt(),
			Schema.isGreaterThanOrEqualTo(0),
			Schema.isLessThanOrEqualTo(MAX_DATE_MS),
		),
		AuditLogEntryId,
	]),
)
const decodeAuditLogCursorParts = Schema.decodeUnknownOption(AuditLogCursorPartsJson)
const encodeAuditLogCursorParts = Schema.encodeSync(AuditLogCursorPartsJson)

/** Opaque keyset cursor on `(occurredAtMs, id)`, matching `ORDER BY occurredAt DESC, id DESC`. */
export const encodeAuditLogCursor = (occurredAtMs: number, id: AuditLogEntryId): string =>
	`${AUDIT_LOG_CURSOR_PREFIX}${Base64Url.encode(encodeAuditLogCursorParts([occurredAtMs, id]))}`

export type AuditLogCursorTarget =
	| { readonly offset: number; readonly before?: undefined }
	| { readonly offset: 0; readonly before: { readonly occurredAtMs: number; readonly id: AuditLogEntryId } }

/**
 * Decode an optional pagination cursor: native keyset (`alogc_…`) or a bounded
 * legacy offset (`off_…`) from an in-flight client.
 */
export const decodeAuditLogCursor = (
	cursor: string | undefined,
): Effect.Effect<AuditLogCursorTarget, ReturnType<typeof V2ParameterInvalid.make>> => {
	if (cursor === undefined) {
		return Effect.succeed({ offset: 0 })
	}
	if (Str.startsWith(AUDIT_LOG_CURSOR_PREFIX)(cursor)) {
		const decoded = Base64Url.decodeString(Str.slice(AUDIT_LOG_CURSOR_PREFIX.length)(cursor))
		if (Result.isFailure(decoded)) {
			return Effect.fail(V2ParameterInvalid.make("Invalid pagination cursor.", { param: "cursor" }))
		}
		return Option.match(decodeAuditLogCursorParts(decoded.success), {
			onNone: () =>
				Effect.fail(V2ParameterInvalid.make("Invalid pagination cursor.", { param: "cursor" })),
			onSome: ([occurredAtMs, id]) =>
				Effect.succeed({
					offset: 0,
					before: { occurredAtMs, id },
				}),
		})
	}
	const offset = decodeOffsetCursor(cursor)
	if (offset === null) {
		return Effect.fail(V2ParameterInvalid.make("Invalid pagination cursor.", { param: "cursor" }))
	}
	if (offset > MAX_AUDIT_LOG_OFFSET) {
		return Effect.fail(
			V2ParameterInvalid.make(
				"Pagination offset exceeds the maximum supported depth; narrow the time range with since/until.",
				{ param: "cursor" },
			),
		)
	}
	return Effect.succeed({ offset })
}

type ActorIdentityFilter = Pick<AuditLogListFilters, "userId" | "apiKeyId" | "actorId">

/**
 * Resolve the public `actor_id` filter to the column it identifies: `key_…` →
 * the API key, `actor_…` → the agent, anything else → a (Clerk-issued, already
 * public) user ID.
 */
const actorIdentityFilter = (publicActorId: string) => {
	const invalid = V2ParameterInvalid.make("Invalid actor_id.", { param: "actor_id" })
	const succeed = (filter: ActorIdentityFilter) => Effect.succeed(filter)
	const asApiKey = decodePublicId(PublicIdPrefixes.apiKey, publicActorId)
	if (asApiKey !== null) {
		return Option.match(decodeApiKeyIdOption(asApiKey), {
			onNone: () => Effect.fail(invalid),
			onSome: (apiKeyId) => succeed({ apiKeyId }),
		})
	}
	const asActor = decodePublicId(PublicIdPrefixes.actor, publicActorId)
	if (asActor !== null) {
		return Option.match(decodeActorIdOption(asActor), {
			onNone: () => Effect.fail(invalid),
			onSome: (actorId) => succeed({ actorId }),
		})
	}
	return Option.match(decodeUserIdOption(publicActorId), {
		onNone: () => Effect.fail(invalid),
		onSome: (userId) => succeed({ userId }),
	})
}

/** The actor's public identifier, matching the ID style of its own resource. */
const publicActorId = (row: AuditLogEntry): string | null => {
	switch (row.actorType) {
		case "api_key":
			return row.apiKeyId === null ? null : encodePublicId(PublicIdPrefixes.apiKey, row.apiKeyId)
		case "agent":
			return row.actorId === null ? null : encodePublicId(PublicIdPrefixes.actor, row.actorId)
		case "user":
			// Clerk user IDs are already prefixed public IDs — passed through as-is.
			return row.userId
		case "system":
			return null
	}
}

/** What the workspace directory can tell us about one member. */
export interface ActorProfile {
	readonly name: string
	readonly imageUrl: string | null
}

/**
 * The name to show for one entry: the label frozen at write time when there is
 * one, else the current directory name — but only for a user actor, and only
 * ever their own.
 *
 * Every API-key and agent row also carries a `userId`, the person who minted
 * the credential. Naming those rows from the directory puts that person's name
 * on an action a key took, which is precisely the attribution an audit log
 * exists to keep straight. Entries written before keys carried their name show
 * an id, which is honest.
 */
export const actorDisplayName = (
	row: Pick<AuditLogEntry, "actorLabel" | "actorType" | "userId">,
	directory: ReadonlyMap<string, ActorProfile>,
): string | null =>
	row.actorLabel ??
	(row.actorType !== "user" || row.userId === null ? null : (directory.get(row.userId)?.name ?? null))

/**
 * The avatar, for user actors only. An API key or an agent has no face, and a
 * departed member has no directory entry to take one from.
 */
export const actorAvatarUrl = (
	row: Pick<AuditLogEntry, "actorType" | "userId">,
	directory: ReadonlyMap<string, ActorProfile>,
): string | null =>
	row.actorType !== "user" || row.userId === null ? null : (directory.get(row.userId)?.imageUrl ?? null)

/**
 * Name the humans. An API key freezes its name into `actorLabel` when the entry
 * is written, which is what an audit trail wants — the name the credential had
 * at the time. A dashboard session has nothing to freeze: Clerk's claims carry
 * no name, and resolving one per write would put a directory call on every
 * telemetry read. So user rows are labelled here, from the directory as it
 * stands, and an id that no longer belongs to a member simply keeps showing as
 * an id.
 */
const toV2AuditLogEntry = (
	row: AuditLogEntry,
	directory: ReadonlyMap<string, ActorProfile>,
): V2AuditLogEntry => ({
	id: row.id,
	object: "audit_log_entry",
	action: row.action,
	outcome: row.outcome,
	denial_reason: row.denialReason,
	actor_type: row.actorType,
	actor_id: publicActorId(row),
	actor_name: actorDisplayName(row, directory),
	actor_avatar_url: actorAvatarUrl(row, directory),
	affected_user: row.affectedUserId,
	source: row.source,
	resource_type: row.resourceType,
	resource_id: row.resourceId,
	changes: row.changes,
	metadata: row.metadata,
	request_id: row.requestId,
	origin_ip: row.originIp,
	origin_country: row.originCountry,
	occurred_at: timestamp(row.occurredAt.toISOString()),
	recorded_at: timestamp(row.recordedAt.toISOString()),
})

export const HttpV2AuditLogLive = HttpApiBuilder.group(MapleApiV2, "auditLog", (handlers) =>
	Effect.gen(function* () {
		const audit = yield* AuditLogService
		const members = yield* OrgMembersService

		/**
		 * Names and avatars for the acting users. A member with no name set falls back to their
		 * email, which is what the rest of the product shows and what an admin reading an audit
		 * trail recognises; an opaque `user_…` is the last resort, not the second one.
		 */
		const directory = (orgId: OrgId) =>
			orgMemberDirectory(members, orgId).pipe(
				Effect.map(
					(known) =>
						new Map(
							Arr.map(
								[...known.values()],
								(member) =>
									[
										member.userId,
										{ name: member.name ?? member.email, imageUrl: member.imageUrl },
									] as const,
							),
						),
				),
			)

		return handlers.handle("list", ({ query }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// The log carries every member's activity, denial history, and origin
				// IP for the whole retention window — org admins only. Scoped API keys
				// are additionally gated by `audit_log:read`.
				yield* Policy.check(tenant.permissions, "audit_log:read", (denial) =>
					V2InsufficientPermissions.make(denial.message),
				)
				const identity =
					query.actor_id !== undefined ? yield* actorIdentityFilter(query.actor_id) : undefined
				const affectedUser =
					query.affected_user !== undefined
						? yield* Effect.fromOption(decodeUserIdOption(query.affected_user), () =>
								V2ParameterInvalid.make("Invalid affected_user.", {
									param: "affected_user",
								}),
							)
						: undefined
				const limit = query.limit ?? LIST_LIMIT_DEFAULT
				const cursor = yield* decodeAuditLogCursor(query.cursor)
				const rows = yield* audit.list(tenant.orgId, {
					...(query.kind !== undefined && query.kind !== "all"
						? { actionKind: query.kind }
						: undefined),
					...Option.match(Option.fromUndefinedOr(query.actor_type), {
						onNone: () => undefined,
						onSome: (actor_type) => ({ actorType: actor_type }),
					}),
					...identity,
					...Option.match(Option.fromUndefinedOr(affectedUser), {
						onNone: () => undefined,
						onSome: (affectedUser) => ({ affectedUserId: affectedUser }),
					}),
					...Option.match(Option.fromUndefinedOr(query.action), {
						onNone: () => undefined,
						onSome: (action) => ({ action }),
					}),
					...Option.match(Option.fromUndefinedOr(query.outcome), {
						onNone: () => undefined,
						onSome: (outcome) => ({ outcome }),
					}),
					...Option.match(Option.fromUndefinedOr(query.resource_type), {
						onNone: () => undefined,
						onSome: (resource_type) => ({ resourceType: resource_type }),
					}),
					...Option.match(Option.fromUndefinedOr(query.resource_id), {
						onNone: () => undefined,
						onSome: (resource_id) => ({ resourceId: resource_id }),
					}),
					...Option.match(Option.fromUndefinedOr(query.changed), {
						onNone: () => undefined,
						onSome: (changed) => ({ changedField: changed }),
					}),
					...Option.match(Option.fromUndefinedOr(query.request_id), {
						onNone: () => undefined,
						onSome: (request_id) => ({ requestId: request_id }),
					}),
					...Option.match(Option.fromUndefinedOr(query.since), {
						onNone: () => undefined,
						onSome: (since) => ({ sinceMs: timestampMs(since) }),
					}),
					...Option.match(Option.fromUndefinedOr(query.until), {
						onNone: () => undefined,
						onSome: (until) => ({ untilMs: timestampMs(until) }),
					}),
					...Option.match(Option.fromUndefinedOr(cursor.before), {
						onNone: () => undefined,
						onSome: (before) => ({ before }),
					}),
					limit: Num.increment(limit),
					offset: cursor.offset,
				})
				const hasMore = rows.length > limit
				const pageRows = hasMore ? Arr.take(rows, limit) : rows
				let data: ReadonlyArray<V2AuditLogEntry> = []
				if (pageRows.length > 0) {
					const known = yield* directory(tenant.orgId)
					data = Arr.map(pageRows, (row) => toV2AuditLogEntry(row, known))
				}
				const last = Arr.last(pageRows)
				const nextCursor =
					hasMore && Option.isSome(last)
						? encodeAuditLogCursor(last.value.occurredAt.getTime(), last.value.id)
						: null
				return {
					object: "list" as const,
					data,
					has_more: hasMore,
					next_cursor: nextCursor,
				}
			}),
		)
	}),
)
