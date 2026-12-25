/** The Audit log tab: the org's audit entries for the URL's filters, a page at a time. */
import { Command, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { AuditActorType, AuditOutcome } from "@maple/domain/http"
import { isAuditAccessAction, isAuditAccessOnlyResource } from "@maple/domain/audit-actions"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client/datetime"
import { Array as Arr, DateTime, Effect, Option, Schema, Stream, String as Str } from "effect"
import { readToday } from "../../../kit/custom-range"
import {
	AUDIT_RANGE_PRESETS,
	type AuditDateRange,
	type AuditLogFilters,
	auditLogSearchFrom,
	linkedAuditEntryId,
	parseAuditLogSearch,
	parseAuditLookup,
} from "./audit-log-filters"
import { AppRoute, hrefOf } from "../../../route"
import { Navigate } from "../../../app-requests"
import { AuditEntriesTag, ListAuditEntries, ListAuditMembers } from "../../../queries/settings-audit"
import { ApiKeyRows, KEYS_LOAD_TIMEOUT_MS } from "../../../queries/settings-keys"
import {
	ANYONE,
	AUDIT_LOG_TAB_ENTRY,
	AuditLogTabMessage as Msg,
	AuditLogTabMessage,
	AuditLogTabModel,
	AuditLogTabProps,
	canLoadMore,
	entryRowId,
	failureOf,
	listOf,
	orAny,
	pivoted,
	requestOf,
	withoutFilter,
} from "./model"
import { auditLogTabView } from "./view"

const asActorType = Schema.decodeUnknownOption(AuditActorType)
const asOutcome = Schema.decodeUnknownOption(AuditOutcome)

/** Refresh, or Retry of a failed first page: the list reads again from its newest entry. */
export class RefreshAuditLog extends Command.Service<RefreshAuditLog>()("audit/Refresh", {
	invalidates: () => [AuditEntriesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A shared entry link opens with its row in view. */
export class ScrollToAuditEntry extends Command.Service<ScrollToAuditEntry>()("audit/ScrollToEntry", {
	args: { id: Schema.String },
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.sync(() => {
			document.getElementById(entryRowId(id))?.scrollIntoView({ block: "center" })
		}),
	)
}

/** "Custom range…" opens on the list's own window once the clock gave today. */
const ResolveAuditCustomToday = Command.make(
	"audit/ResolveCustomToday",
	{
		args: {
			startTime: Schema.NullOr(Schema.String),
			endTime: Schema.NullOr(Schema.String),
			timeZone: Schema.String,
		},
	},
	(seed) =>
		Effect.map(readToday(seed.timeZone), (days) =>
			Msg.ResolvedCustomToday({ seed: { ...seed, ...days } }),
		),
)

export const AuditLogTabDef = Html.component({
	name: "AuditLogTab",
	props: AuditLogTabProps,
	model: AuditLogTabModel,
	message: AuditLogTabMessage,
	queries: {
		entries: {
			query: ListAuditEntries,
			args: ({ props }) => ({
				orgId: props.orgId,
				request: requestOf(parseAuditLogSearch(props.search)),
			}),
		},
		// Self-hosted runs without Clerk: there is no member directory to list.
		members: {
			query: ListAuditMembers,
			args: ({ props }) => (props.isClerk ? { orgId: props.orgId } : undefined),
		},
		// The Person filter and the rows name API keys by their synced names.
		apiKeys: {
			query: ApiKeyRows,
			args: ({ props }) => ({ orgId: props.orgId, loadTimeoutMs: KEYS_LOAD_TIMEOUT_MS }),
		},
	},
})

type Impl = Parameters<typeof AuditLogTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedRefresh: unknown }>
type Step = Parameters<Update["ClickedRefresh"]>[0]

/** The new filters replace the URL's audit params; a shared entry link named one entry, not a view. */
const navigate = ($: Step, filters: AuditLogFilters) =>
	Navigate.make({
		url: hrefOf(
			AppRoute.Settings({
				search: { ...$.props.search, ...auditLogSearchFrom(filters), entry: undefined },
			}),
		),
		isReplace: true,
	})

const filtersOf = ($: Step) => parseAuditLogSearch($.props.search)

const isoToWarehouse = (iso: string | undefined): string | null =>
	iso === undefined ? null : formatWarehouseDateTime(DateTime.toEpochMillis(DateTime.makeUnsafe(iso)))
const warehouseToIso = (value: string): string =>
	DateTime.formatIso(DateTime.makeUnsafe(parseWarehouseDateTime(value)))

const toggled = (values: ReadonlyArray<string>, value: string) =>
	values.includes(value) ? Arr.filter(values, (entry) => entry !== value) : [...values, value]

/** The default view leaves reads and tool calls out, so an action among them needs the full one. */
const kindShowing = (action: string) => (isAuditAccessAction(action) ? { kind: "all" as const } : undefined)

const update: Update = {
	ClickedRefresh: ($) => $.run(RefreshAuditLog.make({})),
	// A failed Load more asks for that page again; a failed first page reads the list again.
	ClickedRetry: ($) =>
		listOf($.queries.entries)?.moreFailure != null && canLoadMore($.queries.entries)
			? $.loadMore("entries")
			: failureOf($.queries.entries) !== null
				? $.run(RefreshAuditLog.make({}))
				: $.model,
	ClickedLoadMore: ($) => (canLoadMore($.queries.entries) ? $.loadMore("entries") : $.model),
	ToggledEntry: ($, { id }) => $.evolve({ expanded: toggled($.model.expanded, id) }),
	ClickedActorType: ($, { value }) =>
		$.run(navigate($, { ...filtersOf($), actorType: Option.getOrUndefined(asActorType(value)) })),
	ClickedOutcome: ($, { value }) =>
		$.run(navigate($, { ...filtersOf($), outcome: Option.getOrUndefined(asOutcome(value)) })),
	PickedPerson: ($, { value }) =>
		$.run(navigate($, { ...filtersOf($), actorId: value === ANYONE ? undefined : value })),
	PickedResourceType: ($, { value }) =>
		$.run(
			navigate($, {
				...filtersOf($),
				resourceType: orAny(value),
				action: undefined,
				...(isAuditAccessOnlyResource(value) ? { kind: "all" as const } : undefined),
			}),
		),
	PickedAction: ($, { value }) =>
		$.run(navigate($, { ...filtersOf($), action: orAny(value), ...kindShowing(value) })),
	PickedAffected: ($, { value }) => $.run(navigate($, { ...filtersOf($), affectedUserId: orAny(value) })),
	ClickedKind: ($, { value }) =>
		$.run(
			navigate($, { ...filtersOf($), kind: value === "access" || value === "all" ? value : undefined }),
		),
	ChangedLookup: ($, { value }) => $.evolve({ lookup: value, isLookupUnknown: false }),
	ClearedLookup: ($) => $.evolve({ lookup: "", isLookupUnknown: false }),
	SubmittedLookup: ($) =>
		Option.match(parseAuditLookup($.model.lookup), {
			onNone: () => $.evolve({ isLookupUnknown: Str.isNonEmpty(Str.trim($.model.lookup)) }),
			onSome: (lookup) =>
				$.evolve({ lookup: "", isLookupUnknown: false }).run(
					navigate($, {
						...filtersOf($),
						[lookup.key]: lookup.value,
						// A looked-up action names its resource type; a stale one would hide it.
						...(lookup.key === "action" && {
							resourceType: undefined,
							...kindShowing(lookup.value),
						}),
					}),
				),
		}),
	RemovedFilter: ($, { key }) => $.run(navigate($, withoutFilter(filtersOf($), key))),
	ClickedPivot: ($, { key, value }) => {
		const next = pivoted(filtersOf($), key, value)
		// An entry link's window is that entry's minute: "every entry with this" must not stay inside it.
		return $.run(
			navigate($, $.props.search.entry === undefined ? next : { ...next, range: { kind: "all" } }),
		)
	},
	// Closing the popover drops a half-picked custom range.
	ChangedDateOpen: ($, { open }) =>
		$.evolve(open ? { isDateOpen: true } : { isDateOpen: false, custom: null }),
	ClickedRangePreset: ($, { value }) => {
		const range: AuditDateRange = Option.match(
			Arr.findFirst(AUDIT_RANGE_PRESETS, (option) => option.value === value),
			{
				onNone: (): AuditDateRange => ({ kind: "all" }),
				onSome: (preset): AuditDateRange => ({ kind: "preset", preset: preset.value }),
			},
		)
		return $.evolve({ isDateOpen: false }).run(navigate($, { ...filtersOf($), range }))
	},
	ClickedCustomRange: ($) => {
		const range = filtersOf($).range
		return $.run(
			ResolveAuditCustomToday.make({
				startTime: range.kind === "custom" ? isoToWarehouse(range.since) : null,
				endTime: range.kind === "custom" ? isoToWarehouse(range.until) : null,
				timeZone: $.props.timeZone,
			}),
		)
	},
	ResolvedCustomToday: ($, { seed }) => $.evolve({ custom: seed }),
	CancelledCustomRange: ($) => $.evolve({ custom: null }),
	AppliedCustomRange: ($, { startTime, endTime }) =>
		$.evolve({ custom: null, isDateOpen: false }).run(
			navigate($, {
				...filtersOf($),
				range: { kind: "custom", since: warehouseToIso(startTime), until: warehouseToIso(endTime) },
			}),
		),
	ClickedClearFilters: ($) => $.run(navigate($, { range: { kind: "all" }, kind: filtersOf($).kind })),
	RevealedEntry: ($, { id }) =>
		$.evolve({
			revealed: id,
			expanded: $.model.expanded.includes(id) ? $.model.expanded : [...$.model.expanded, id],
		}).run(ScrollToAuditEntry.make({ id })),
}

const subscriptions: Impl["subscriptions"] = ($) => {
	// A shared link opens on its entry, once, on whichever page holds it.
	const linked = linkedAuditEntryId($.props.search)
	const isListed =
		linked !== null &&
		linked !== $.model.revealed &&
		Arr.some(listOf($.queries.entries)?.entries ?? [], (entry) => entry.id === linked)
	return [
		isListed &&
			linked !== null &&
			Subscription.make("reveal-entry", linked, (id) => Stream.make(Msg.RevealedEntry({ id }))),
	]
}

const view: Impl["view"] = (h, model) => auditLogTabView(h, { model, props: h.props, queries: h.queries })

export const AuditLogTab = AuditLogTabDef.make({
	init: () => AUDIT_LOG_TAB_ENTRY,
	update,
	subscriptions,
	view,
})

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededAuditLogTab = (seed: Partial<AuditLogTabModel>) =>
	AuditLogTabDef.make({ init: () => ({ ...AUDIT_LOG_TAB_ENTRY, ...seed }), update, subscriptions, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const auditLogTabLayers = [
	ListAuditEntries.layer,
	ListAuditMembers.layer,
	RefreshAuditLog.layer,
	ScrollToAuditEntry.layer,
] as const
