// User paths over `product_events`: what people do in the steps after (or
// before) one anchor event.
//
// Per person the walk starts at the anchor — the first occurrence going
// forward, the last going backward — and only the rows inside the window
// around it are gathered, in `(ts, seq)` order. The anchor row is always kept;
// `include` / `exclude` narrow the rows after it. Consecutive repeats
// collapse, the sequence is truncated to `depth` hops, and each hop is one
// `(hop, fromNode, toNode)` row; a person whose sequence ends before `depth`
// emits a hop into `''` — the chart's "Ended". Only the top `branches` nodes
// per column are named; the rest fold into `$other` on both sides of every
// hop, so the flows a reader sees always add up.
//
// The sequence work is raw SQL over per-person arrays (`arrayFirstIndex`,
// `arrayCompact`, `arrayMap` with lambdas), which the builder cannot express;
// every column the raw strings name is one the same query projects, and every
// user-supplied value (the anchor, the excluded names) enters through a typed
// condition, never a string.

import * as CH from "@maple-dev/effect-orm/expr"
import { param, from, fromQuery, inSubquery } from "@maple-dev/effect-orm/clickhouse"
import type { CHQuery, ColumnDefs } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { Result, Schema, Array as Arr, String as Str } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"
import type { AttributeFilter } from "@maple/domain/query-engine"
import { orgIdParam } from "../tables"
import { CHNumber } from "../schema"
import {
	LINK_ALIAS,
	ProductEventsFunnelError,
	eventDisplayName,
	PAGE_VIEW_KINDS,
	eventStepCondition,
	epochMs,
	flag,
	hasPopulationFilter,
	personPropertyConditions,
	identityLinksByVisitor,
	matchingPersonsSubquery,
	personKey,
	type FunnelKeyBy,
	type FunnelStep,
	type OpenJoinAccessor,
	type OpenJoinQuery,
	type ProductEventsFilters,
} from "./product-events"

export type PathsDirection = "after" | "before"
/** Which rows take part in a sequence: page views, custom events, or both. */
export type PathsInclude = "all" | "events" | "pages"

export type PathsAnchor = Extract<FunnelStep, { kind: "event" | "page" }>

export interface ProductEventsPathsOpts {
	readonly anchor: PathsAnchor
	readonly direction: PathsDirection
	/** Hops away from the anchor to draw, 1..5. */
	readonly depth: number
	/** Named nodes per column; the rest fold into `$other`. 1..10. */
	readonly branches: number
	readonly keyBy: FunnelKeyBy
	/** How far from the anchor a hop may be, in seconds. */
	readonly windowSeconds: number
	readonly include?: PathsInclude | undefined
	/** Names (event names / page paths) dropped before sequencing — heartbeats, "/". */
	readonly exclude?: ReadonlyArray<string> | undefined
	readonly filters?: ProductEventsFilters
	/** User and account property filters, as a funnel takes them (`personPropertyConditions`). */
	readonly userPropertyFilters?: ReadonlyArray<AttributeFilter>
	readonly groupPropertyFilters?: ReadonlyArray<AttributeFilter>
}

export const PATHS_MAX_DEPTH = 5
export const PATHS_MAX_BRANCHES = 10
/** The folded remainder of a column, on the wire. */
export const PATHS_OTHER = "$other"

export const productEventsPathsRowSchema = Schema.Struct({
	/** 1-based: `fromNode` sits in column `hop - 1`, `toNode` in column `hop`. */
	hop: CHNumber,
	fromNode: Schema.String,
	/** `''` when the person's sequence ended here; `$other` for a folded node. */
	toNode: Schema.String,
	count: CHNumber,
})
export type ProductEventsPathsOutput = typeof productEventsPathsRowSchema.Type

function validate(opts: ProductEventsPathsOpts): ProductEventsFunnelError | undefined {
	if (!Number.isInteger(opts.depth) || opts.depth < 1 || opts.depth > PATHS_MAX_DEPTH) {
		return new ProductEventsFunnelError({
			reason: "InvalidLimit",
			message: `paths depth must be an integer in 1..${PATHS_MAX_DEPTH}, got ${String(opts.depth)}`,
		})
	}
	if (!Number.isInteger(opts.branches) || opts.branches < 1 || opts.branches > PATHS_MAX_BRANCHES) {
		return new ProductEventsFunnelError({
			reason: "InvalidLimit",
			message: `paths branches must be an integer in 1..${PATHS_MAX_BRANCHES}, got ${String(opts.branches)}`,
		})
	}
	if (!Number.isFinite(opts.windowSeconds) || opts.windowSeconds <= 0) {
		return new ProductEventsFunnelError({
			reason: "InvalidWindow",
			message: `windowSeconds must be a positive number, got ${String(opts.windowSeconds)}`,
		})
	}
	const anchorName = opts.anchor.kind === "event" ? opts.anchor.eventName : opts.anchor.pagePath
	if (Str.trim(anchorName) === "") {
		return new ProductEventsFunnelError({
			reason: "NoSteps",
			message: "paths need an anchor event or page",
		})
	}
	return undefined
}

/** The include filter over a projected `kind` column; `undefined` for "all". Pages cover mobile screens. */
function includeCondition(kind: CH.Expr<string>, include: PathsInclude): CH.Condition | undefined {
	switch (include) {
		case "all":
			return undefined
		case "events":
			return CH.notInList(kind, PAGE_VIEW_KINDS)
		case "pages":
			return CH.inList(kind, PAGE_VIEW_KINDS)
	}
}

/**
 * The rows a path is walked over: for every person with the anchor in range,
 * the events inside the window around that person's anchor (the first going
 * forward, the last going backward), as `(key, ts, seq, name, isAnchor)`.
 *
 * The anchor's own rows always qualify; `include` / `exclude` narrow the rest.
 * Bounding by the anchor window HERE, before any aggregation, is what keeps
 * the per-person arrays small and deterministic — an unordered cap on
 * `groupArray` could drop the anchor itself for a bot-like visitor.
 */
function pathEventsBranch(opts: ProductEventsPathsOpts, filters: ProductEventsFilters) {
	const keyBy = opts.keyBy
	const include = opts.include ?? "all"
	const exclude = opts.exclude ?? []
	const forward = opts.direction === "after"
	const windowMs = opts.windowSeconds * 1000

	const withIdentity = (): OpenJoinQuery<typeof Datasources.productEvents.columns> => {
		const base: OpenJoinQuery<typeof Datasources.productEvents.columns> = from(
			Datasources.productEvents,
			"e",
		)
		return keyBy === "person"
			? base.leftJoinQuery(identityLinksByVisitor(), LINK_ALIAS, (e, link) =>
					e.VisitorId.eq(link.VisitorId),
				)
			: base
	}
	const keyOf = ($: OpenJoinAccessor<typeof Datasources.productEvents.columns>) =>
		personKey(keyBy, $, keyBy === "person" ? $[LINK_ALIAS] : undefined)
	const inRange = ($: OpenJoinAccessor<typeof Datasources.productEvents.columns>) => [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
		keyOf($).neq(""),
		hasPopulationFilter(filters)
			? inSubquery(keyOf($), matchingPersonsSubquery(keyBy, filters))
			: undefined,
		...personPropertyConditions(keyBy, keyOf($), opts),
	]

	// Each person's anchor instant. Rows are read by `idx_event_name` for an
	// event anchor, so this is the cheap side.
	const anchorTimes = withIdentity()
		.select(($) => ({
			key: keyOf($),
			anchorTs: forward ? CH.min_(epochMs($.Timestamp)) : CH.max_(epochMs($.Timestamp)),
		}))
		.where(($) => [...inRange($), eventStepCondition($, opts.anchor)])
		.groupBy("key")

	const rows = withIdentity()
		.select(($) => ({
			key: keyOf($),
			ts: epochMs($.Timestamp),
			seq: $.Seq,
			kind: $.Kind,
			name: eventDisplayName($),
			isAnchor: flag(eventStepCondition($, opts.anchor) ?? CH.rawCond("0")),
		}))
		.where(($) => inRange($))

	return fromQuery(rows, "r")
		.innerJoinQuery(anchorTimes, "a", (r, a) => r.key.eq(a.key))
		.select(($) => ({
			key: $.key,
			ts: $.ts,
			seq: $.seq,
			name: $.name,
			isAnchor: $.isAnchor,
		}))
		.where(($) => {
			const ts = $.ts as CH.Expr<number>
			const anchorTs = $.a.anchorTs as CH.Expr<number>
			const narrowing = Arr.filter(
				[
					includeCondition($.kind as CH.Expr<string>, include),
					exclude.length > 0 ? CH.notInList($.name as CH.Expr<string>, exclude) : undefined,
				],
				(cond): cond is CH.Condition => cond !== undefined,
			)
			const narrowed = Arr.reduce<CH.Condition, CH.Condition | undefined>(
				narrowing,
				undefined,
				(acc, cond) => (acc ? acc.and(cond) : cond),
			)
			return [
				forward ? ts.gte(anchorTs) : ts.lte(anchorTs),
				forward ? ts.lte(anchorTs.add(windowMs)) : ts.gte(anchorTs.sub(windowMs)),
				// The anchor row is never filtered away by its own kind or name.
				narrowed ? ($.isAnchor as CH.Expr<number>).eq(1).or(narrowed) : undefined,
			]
		})
}

/**
 * `{ hop, fromNode, toNode, count }` hops, top `branches` nodes named per column.
 *
 * Rows come back ordered by hop then count; `hop` runs 1..depth
 * whichever the direction — the reader flips the columns for `before`.
 */
export function productEventsPathsQuery(
	opts: ProductEventsPathsOpts,
): Result.Result<CHQuery<ColumnDefs, ProductEventsPathsOutput>, ProductEventsFunnelError> {
	const invalid = validate(opts)
	if (invalid !== undefined) return Result.fail(invalid)
	const filters = opts.filters ?? {}
	const forward = opts.direction === "after"

	// Per person: the `(ts, seq, name, isAnchor)` tuples in event order —
	// `Seq` breaks ties inside a millisecond, as the table's sorting key does —
	// reversed for a backward walk so "first anchor, then onward" reads the
	// same either way. The rows are already bounded to the anchor window.
	const ordered = forward ? "evs" : "arrayReverse(evs)"

	const perPerson = fromQuery(pathEventsBranch(opts, filters), "path_events")
		.select(($) => ({
			key: $.key,
			evs: CH.untypedExpr("arraySort(x -> (x.1, x.2), groupArray(tuple(ts, seq, name, isAnchor)))"),
		}))
		.groupBy("key")

	// Compact BEFORE truncating: a run of repeats is one node, and must not eat
	// the hops behind it.
	const sequences = fromQuery(perPerson, "per_person")
		.select(($) => ({
			key: $.key,
			anchorIdx: CH.rawExpr<number>(`arrayFirstIndex(x -> x.4 = 1, ${ordered})`, T.uint32),
			seq: CH.rawExpr<ReadonlyArray<string>>(
				`arraySlice(arrayCompact(arrayMap(x -> x.3, arraySlice(${ordered}, anchorIdx))), 1, ${opts.depth + 1})`,
				T.array(T.string),
			),
		}))
		.where(() => [CH.rawCond("anchorIdx > 0")])

	// One row per hop. `toNode = ''` when the sequence ends inside `depth`; the hop
	// out of the last drawn column is not emitted, since the person may well
	// have gone on.
	const edges = fromQuery(sequences, "sequences").select(($) => ({
		key: $.key,
		edge: CH.untypedExpr(
			`arrayJoin(arrayMap(i -> tuple(i, arrayElement(seq, i), if(i < length(seq), arrayElement(seq, i + 1), '')), arrayEnumerate(seq)))`,
		),
	}))
	const flatQuery = fromQuery(edges, "edges")
		.select(($) => ({
			key: $.key,
			hop: CH.rawExpr<number>("tupleElement(edge, 1)", T.uint32),
			fromNode: CH.rawExpr<string>("tupleElement(edge, 2)", T.string),
			toNode: CH.rawExpr<string>("tupleElement(edge, 3)", T.string),
		}))
		.where(() => [CH.rawCond(`tupleElement(edge, 1) <= ${opts.depth}`)])
	// The hop rows are read twice below (the ranking, and the mapping join) as
	// subqueries, not a CTE: an org-scoped warehouse token only resolves a CTE at
	// the level that declares it, and the ranking reads it two subqueries deep
	// (HTTP 409 "Unable to resolve resources"). ClickHouse re-runs a CTE body at
	// every read anyway, so the work is the same.

	// The named nodes: per column (a `toNode` at `hop`), the `branches` most
	// visited. Ranked with a per-column array head rather than `LIMIT BY`.
	const nodeCounts = fromQuery(flatQuery, "path_hops")
		.select(($) => ({ hop: $.hop, name: $.toNode, n: CH.count() }))
		.where(($) => [$.toNode.neq("")])
		.groupBy("hop", "name")
	const ranked = fromQuery(nodeCounts, "node_counts")
		.select(($) => ({
			hop: $.hop,
			head: CH.untypedExpr(
				`arraySlice(arrayReverseSort(x -> x.2, groupArray(tuple(name, n))), 1, ${opts.branches})`,
			),
		}))
		.groupBy("hop")
	const keptEntries = fromQuery(ranked, "ranked").select(($) => ({
		hop: $.hop,
		entry: CH.untypedExpr("arrayJoin(head)"),
	}))
	const kept = fromQuery(keptEntries, "kept_entries").select(($) => ({
		hop: $.hop,
		// The hop this node's OUTGOING edges sit at, so an edge's `fromNode` joins on it.
		nextHop: ($.hop as CH.Expr<number>).add(1),
		name: CH.rawExpr<string>("tupleElement(entry, 1)", T.string),
	}))

	const mapped = fromQuery(flatQuery, "h")
		.leftJoinQuery(kept, "kf", (h, kf) => h.hop.eq(kf.nextHop).and(h.fromNode.eq(kf.name)))
		.leftJoinQuery(kept, "kt", (h, kt) => h.hop.eq(kt.hop).and(h.toNode.eq(kt.name)))
		.select(($) => {
			const hop = $.hop as CH.Expr<number>
			const fromName = $.fromNode as CH.Expr<string>
			const toName = $.toNode as CH.Expr<string>
			const keptFrom = CH.coalesce($.kf.name, CH.lit(""))
			const keptTo = CH.coalesce($.kt.name, CH.lit(""))
			return {
				hop,
				// Column 0 is the anchor alone, so a first hop's `fromNode` is always named.
				fromNode: CH.multiIf(
					[
						[hop.eq(1), fromName],
						[keptFrom.neq(""), fromName],
					],
					CH.lit(PATHS_OTHER),
				),
				toNode: CH.multiIf(
					[
						[toName.eq(""), CH.lit("")],
						[keptTo.neq(""), toName],
					],
					CH.lit(PATHS_OTHER),
				),
				count: CH.count(),
			}
		})
		.groupBy("hop", "fromNode", "toNode")

	return Result.succeed(
		fromQuery(mapped, "mapped")
			.select(($) => ({ hop: $.hop, fromNode: $.fromNode, toNode: $.toNode, count: $.count }))
			.orderBy(["hop", "asc"], ["count", "desc"], ["fromNode", "asc"], ["toNode", "asc"])
			.format("JSON"),
	)
}
