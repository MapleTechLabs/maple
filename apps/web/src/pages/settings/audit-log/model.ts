// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Audit log tab's props, Model and messages, and the filters it derives from the `/settings` search. */
import { UiSchema } from "effect/ui"
import type { V2ApiKey, V2AuditLogEntry } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	AUDIT_RANGE_PRESETS,
	type AuditDateRange,
	type AuditLogFilters,
	auditLogKindOf,
} from "./audit-log-filters"
import { SettingsSearch } from "../../../route/search"
import { CustomRangeSeed } from "../../../kit/CustomRange"
import type { LiveApiKeys } from "../../../queries/settings-keys"
import type { AuditPage, AuditRequest, PersonOption } from "../../../queries/settings-audit"

export const ANYONE = "anyone"
/** The "no filter" value of the resource type, action and affected user selects. */
export const ANY = "any"

export const AuditLogTabProps = Schema.Struct({
	orgId: Schema.String,
	/** The `/settings` search: the filters live there, and a change goes back as a navigation. */
	search: SettingsSearch,
	nowMs: Schema.Number,
	timeZone: Schema.String,
	/** Clerk mode: there is a member directory to name people by. */
	isClerk: Schema.Boolean,
})
export type AuditLogTabProps = typeof AuditLogTabProps.Type

export const AuditLogTabModel = Schema.Struct({
	expanded: Schema.Array(Schema.String),
	/** The shared entry link already opened on its entry: it opens once. */
	revealed: Schema.NullOr(Schema.String),
	isDateOpen: Schema.Boolean,
	/** The date popover's custom tab, open once the clock gave today. */
	custom: Schema.NullOr(CustomRangeSeed),
	/** The lookup field's draft: a pasted id or action, applied on Enter. */
	lookup: Schema.String,
	/** The last Enter matched no id shape or action. */
	isLookupUnknown: Schema.Boolean,
})
export type AuditLogTabModel = typeof AuditLogTabModel.Type

export const AUDIT_LOG_TAB_ENTRY: AuditLogTabModel = {
	expanded: [],
	revealed: null,
	isDateOpen: false,
	custom: null,
	lookup: "",
	isLookupUnknown: false,
}

const picked = { value: Schema.String }

export const AuditLogTabMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	ClickedRetry: {},
	ClickedLoadMore: {},
	ToggledEntry: { id: Schema.String },
	ClickedActorType: picked,
	ClickedOutcome: picked,
	PickedPerson: picked,
	PickedResourceType: picked,
	PickedAction: picked,
	PickedAffected: picked,
	ChangedDateOpen: { open: Schema.Boolean },
	ClickedRangePreset: picked,
	ClickedCustomRange: {},
	ResolvedCustomToday: { seed: CustomRangeSeed },
	AppliedCustomRange: { startTime: Schema.String, endTime: Schema.String },
	CancelledCustomRange: {},
	ClickedClearFilters: {},
	ClickedKind: picked,
	ChangedLookup: picked,
	SubmittedLookup: {},
	ClearedLookup: {},
	/** A filter chip's x: the key of the filter it removes. */
	RemovedFilter: { key: Schema.String },
	/** "Filter" beside a value in an entry's detail: the filter key and the value to filter by. */
	ClickedPivot: { key: Schema.String, value: Schema.String },
	/** A shared entry link's entry arrived in the list: it opens, once. */
	RevealedEntry: { id: Schema.String },
})
export type AuditLogTabMessage = typeof AuditLogTabMessage.Type

type More =
	| Readonly<{ _tag: "Available" }>
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "End" }>
	| Readonly<{ _tag: "Failed"; error: LoadFailure }>

export type AuditEntries = AsyncResult.AsyncResult<
	Readonly<{ items: ReadonlyArray<V2AuditLogEntry>; pages: ReadonlyArray<AuditPage>; more: More }>,
	LoadFailure
>

export type AuditQueries = Readonly<{
	entries: AuditEntries
	members: AsyncResult.AsyncResult<ReadonlyArray<PersonOption>>
	apiKeys: AsyncResult.AsyncResult<LiveApiKeys>
}>

export type AuditCtx = Readonly<{
	model: AuditLogTabModel
	props: AuditLogTabProps
	queries: AuditQueries
}>

export const membersOf = (queries: Pick<AuditQueries, "members">): ReadonlyArray<PersonOption> =>
	AsyncResult.isSuccess(queries.members) ? queries.members.value : []

export const apiKeysOf = (queries: Pick<AuditQueries, "apiKeys">): ReadonlyArray<V2ApiKey> =>
	AsyncResult.isSuccess(queries.apiKeys) && queries.apiKeys.value._tag === "Rows"
		? queries.apiKeys.value.rows
		: []

/** The list as it stands: its entries (kept through a refetch), whether more remain, and the reads in flight. */
export type AuditListView = Readonly<{
	entries: ReadonlyArray<V2AuditLogEntry>
	hasMore: boolean
	isLoadingMore: boolean
	/** A Load more failed: the entries stay, and Retry asks for that page again. */
	moreFailure: LoadFailure | null
}>

export const listOf = (entries: AuditEntries): AuditListView | null =>
	Option.getOrNull(
		Option.map(AsyncResult.value(entries), (value) => ({
			entries: value.items,
			hasMore: value.more._tag !== "End",
			isLoadingMore: value.more._tag === "Loading",
			moreFailure: value.more._tag === "Failed" ? value.more.error : null,
		})),
	)

/** The first page's read failed: with no list yet it is the whole body, else a row under the list. */
export const failureOf = (entries: AuditEntries): LoadFailure | null =>
	AsyncResult.isFailure(entries) ? Option.getOrNull(AsyncResult.error(entries)) : null

/** A read of the list is in flight that nobody can see yet: the list dims and Refresh spins. */
export const isWaitingOf = (entries: AuditEntries): boolean =>
	entries.waiting || (listOf(entries)?.isLoadingMore ?? false)

/** A Load more may start: the list has a next page and is neither loading it nor reading page 1 again. */
export const canLoadMore = (entries: AuditEntries): boolean =>
	AsyncResult.isSuccess(entries) &&
	!entries.waiting &&
	(entries.value.more._tag === "Available" || entries.value.more._tag === "Failed")

const presetMsOf = (range: AuditDateRange): number | undefined =>
	range.kind === "preset"
		? Option.getOrUndefined(
				Option.flatMap(
					Arr.findFirst(AUDIT_RANGE_PRESETS, (preset) => preset.value === range.preset),
					(preset) => Option.fromNullishOr(preset.ms),
				),
			)
		: undefined

/** The list's filters from the URL; a rolling window resolves when its first page is read. */
export const requestOf = (filters: AuditLogFilters): AuditRequest => {
	const range = filters.range
	const kind = auditLogKindOf(filters)
	const presetMs = presetMsOf(range)
	return {
		...(kind !== "all" && { kind }),
		...Option.match(Option.fromUndefinedOr(filters.resourceType), {
			onNone: () => undefined,
			onSome: (resourceType) => ({ resourceType }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.action), {
			onNone: () => undefined,
			onSome: (action) => ({ action }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.resourceId), {
			onNone: () => undefined,
			onSome: (resourceId) => ({ resourceId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.affectedUserId), {
			onNone: () => undefined,
			onSome: (affectedUserId) => ({ affectedUserId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.requestId), {
			onNone: () => undefined,
			onSome: (requestId) => ({ requestId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.actorType), {
			onNone: () => undefined,
			onSome: (actorType) => ({ actorType }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.actorId), {
			onNone: () => undefined,
			onSome: (actorId) => ({ actorId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.outcome), {
			onNone: () => undefined,
			onSome: (outcome) => ({ outcome }),
		}),
		...(range.kind === "custom" && range.since !== undefined && { since: range.since }),
		...(range.kind === "custom" && range.until !== undefined && { until: range.until }),
		...Option.match(Option.fromUndefinedOr(presetMs), {
			onNone: () => undefined,
			onSome: (presetMs) => ({ presetMs }),
		}),
	}
}

export const orAny = (value: string) => (value === ANY ? undefined : value)

/** The filters without one of them: what a chip's x navigates to. */
export const withoutFilter = (filters: AuditLogFilters, key: string): AuditLogFilters => {
	switch (key) {
		case "range":
			return { ...filters, range: { kind: "all" } }
		case "resourceType":
			// An action belongs to its resource type; it goes with it.
			return { ...filters, resourceType: undefined, action: undefined }
		case "actorId":
		case "actorType":
		case "outcome":
		case "action":
		case "resourceId":
		case "affectedUserId":
		case "requestId":
			return { ...filters, [key]: undefined }
		default:
			return filters
	}
}

/** The filters a detail pivot navigates to: the value replaces that filter, the rest stay. */
export const pivoted = (filters: AuditLogFilters, key: string, value: string): AuditLogFilters => {
	switch (key) {
		case "action": {
			// The action select lives under its resource type, so pick that too.
			const resourceType = Arr.headNonEmpty(Str.split(".")(value))
			return { ...filters, action: value, resourceType }
		}
		case "actorId":
			// A person's entries are any actor type; a stale type filter would hide them.
			return { ...filters, actorId: value, actorType: undefined }
		case "resourceId":
		case "affectedUserId":
		case "requestId":
			return { ...filters, [key]: value }
		default:
			return filters
	}
}

/** The detail row's DOM id: what a shared link scrolls to. */
export const entryRowId = (id: string) => `audit-entry-row-${id}`

/** A member's name for a `user_…` id, from the org's memberships; null for anyone else. */
export const memberName = (members: ReadonlyArray<PersonOption>, userId: string | null): string | null =>
	userId === null
		? null
		: Option.getOrNull(
				Option.map(
					Arr.findFirst(members, (member) => member.value === userId),
					(member) => member.label,
				),
			)
