// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Audit log tab's reads: the entries a page at a time for the URL's filters, and the org's members. */
import { Query } from "effect/ui"
import { AuditActorType, AuditOutcome } from "@maple/domain/http"
import { V2AuditLogEntry } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Clock, DateTime, Effect, Option, Schema } from "effect"
import { memberDisplayName } from "../pages/settings/shared/members"
import { MapleApiV2Client } from "../platform/api-clients"
import { clerkTry, currentClerkOrganization } from "../platform/clerk"

const AUDIT_LOG_PAGE_LIMIT = 50

/** The list's filters: what `auditLog.list` is asked for, the page aside. */
export const AuditRequest = Schema.Struct({
	actorType: Schema.optional(AuditActorType),
	actorId: Schema.optional(Schema.String),
	outcome: Schema.optional(AuditOutcome),
	/** `changes` or `access`; absent lists both. */
	kind: Schema.optional(Schema.Literals(["changes", "access"])),
	resourceType: Schema.optional(Schema.String),
	action: Schema.optional(Schema.String),
	resourceId: Schema.optional(Schema.String),
	affectedUserId: Schema.optional(Schema.String),
	requestId: Schema.optional(Schema.String),
	since: Schema.optional(Schema.String),
	until: Schema.optional(Schema.String),
	/** A rolling window's length: resolved to `since` when the list's first page is read. */
	presetMs: Schema.optional(Schema.Number),
})
export type AuditRequest = typeof AuditRequest.Type

/**
 * Where the next page reads from: the API's cursor, and the window the list started with. The
 * ceiling is frozen on the first Load more so later offsets address a list that cannot grow, and a
 * rolling window's `since` stays what it resolved to when the list started.
 */
export const AuditCursor = Schema.Struct({
	cursor: Schema.String,
	since: Schema.NullOr(Schema.String),
	until: Schema.NullOr(Schema.String),
})
export type AuditCursor = typeof AuditCursor.Type

export const AuditPage = Schema.Struct({
	data: Schema.Array(V2AuditLogEntry),
	nextCursor: Schema.NullOr(Schema.String),
	/** The `since` this page was read with (a rolling window's, resolved). */
	since: Schema.NullOr(Schema.String),
	/** The ceiling later pages keep: the newest entry the list showed when it started paging. */
	until: Schema.NullOr(Schema.String),
})
export type AuditPage = typeof AuditPage.Type

/** An entry was written while the tab is open, or Refresh: the list starts again. */
export const AuditEntriesTag = Query.Tag("auditEntries")

const pageQuery = (request: AuditRequest, cursor: AuditCursor | null, since: string | undefined) => {
	const until = cursor?.until ?? request.until
	return {
		limit: AUDIT_LOG_PAGE_LIMIT,
		...(cursor !== null && { cursor: cursor.cursor }),
		kind: request.kind ?? ("all" as const),
		...Option.match(Option.fromUndefinedOr(request.resourceType), {
			onNone: () => undefined,
			onSome: (resourceType) => ({ resource_type: resourceType }),
		}),
		...Option.match(Option.fromUndefinedOr(request.action), {
			onNone: () => undefined,
			onSome: (action) => ({ action }),
		}),
		...Option.match(Option.fromUndefinedOr(request.resourceId), {
			onNone: () => undefined,
			onSome: (resourceId) => ({ resource_id: resourceId }),
		}),
		...Option.match(Option.fromUndefinedOr(request.affectedUserId), {
			onNone: () => undefined,
			onSome: (affectedUserId) => ({ affected_user: affectedUserId }),
		}),
		...Option.match(Option.fromUndefinedOr(request.requestId), {
			onNone: () => undefined,
			onSome: (requestId) => ({ request_id: requestId }),
		}),
		...Option.match(Option.fromUndefinedOr(request.actorType), {
			onNone: () => undefined,
			onSome: (actorType) => ({ actor_type: actorType }),
		}),
		...Option.match(Option.fromUndefinedOr(request.actorId), {
			onNone: () => undefined,
			onSome: (actorId) => ({ actor_id: actorId }),
		}),
		...Option.match(Option.fromUndefinedOr(request.outcome), {
			onNone: () => undefined,
			onSome: (outcome) => ({ outcome }),
		}),
		...Option.match(Option.fromUndefinedOr(since), {
			onNone: () => undefined,
			onSome: (since) => ({ since }),
		}),
		...Option.match(Option.fromUndefinedOr(until), {
			onNone: () => undefined,
			onSome: (until) => ({ until }),
		}),
	}
}

/** The audit log, newest first, a page at a time (Load more). */
export class ListAuditEntries extends Query.InfiniteService<ListAuditEntries>()("maple/ListAuditEntries", {
	args: { orgId: Schema.String, request: AuditRequest },
	page: AuditPage,
	items: (page: AuditPage) => page.data,
	key: (entry) => entry.id,
	cursor: AuditCursor,
	next: (last: AuditPage) =>
		last.nextCursor === null
			? Option.none()
			: Option.some({ cursor: last.nextCursor, since: last.since, until: last.until }),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AuditEntriesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ request }, cursor) =>
					Effect.gen(function* () {
						const after = Option.getOrNull(cursor)
						const nowMs = yield* Clock.currentTimeMillis
						// A later page reuses the window its list started with.
						const since =
							after !== null
								? (after.since ?? undefined)
								: request.presetMs !== undefined
									? DateTime.formatIso(
											DateTime.makeUnsafe(Num.subtract(nowMs, request.presetMs)),
										)
									: request.since
						const response = yield* client.auditLog.list({
							query: pageQuery(request, after, since),
						})
						return {
							data: response.data,
							nextCursor: response.has_more ? response.next_cursor : null,
							since: since ?? null,
							until: after?.until ?? response.data[0]?.occurred_at ?? null,
						}
					}).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** A Person filter option: a member's user id, or an API key's public id, and its label. */
export const PersonOption = Schema.Struct({ value: Schema.String, label: Schema.String })
export type PersonOption = typeof PersonOption.Type

/** Members by user id, for the Person filter (Clerk only); none on a failed read. */
export class ListAuditMembers extends Query.Service<ListAuditMembers>()("maple/ListAuditMembers", {
	args: { orgId: Schema.String },
	success: Schema.Array(PersonOption),
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			currentClerkOrganization.pipe(
				Effect.flatMap((organization) =>
					clerkTry("", () => organization.getMemberships({ pageSize: 100 })),
				),
				Effect.map((page) =>
					Arr.flatMap(page.data, (membership) => {
						const userId = membership.publicUserData?.userId
						return userId === undefined || userId === null
							? []
							: [
									{
										value: userId,
										label: memberDisplayName(membership.publicUserData) ?? userId,
									},
								]
					}),
				),
				Effect.orElseSucceed((): ReadonlyArray<PersonOption> => []),
			),
		),
	)
}
