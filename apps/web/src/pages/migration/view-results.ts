/** What the check found so far: one row for the history and each kind, which open to the numbers. */
import type { V2Migration } from "@maple/domain/http/v2"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Number as Num, String as Str } from "effect"
import { failureOf, latestValueOf } from "../../queries/result"
import type { MigrationQueries, PageState } from "./def"
import { importedHistory } from "./derive"
import { KIND_LABEL, KIND_NOUN, SIGNAL_LABEL, toolNameOf } from "./format"
import { MigrationMessage } from "./messages"
import { isReading, itemsOf, nextCursorOf, type Reads, readFailure } from "./reads"
import {
	apartLabel,
	historyResult,
	kindResult,
	resultDescription,
	resultKinds,
	resultTitle,
	signalResults,
	sortedResults,
	type HistoryResult,
	type SignalResult,
} from "./results"
import { ToolMark } from "./ToolMark"
import { ComparisonTable, differenceLabel, itemComparison, NONE, toolHeadOf } from "./view-comparison"
import { type H, KindIcon, OpenRow, type Part, RowBox, RowList } from "./view-parts"

/** Entries of an open row before "Show all". */
const SHOWN = 6
/** Differing days a row names. */
const DAYS_NAMED = 3

type Status = Readonly<{ label: string; variant: "ok" | "warn" | "done" | "muted" }>

const differLabel = (count: number): string =>
	`${count.toLocaleString("en-US")} ${count === 1 ? "differs" : "differ"}`

const ratio = (part: number, all: number): string =>
	`${part.toLocaleString("en-US")} of ${all.toLocaleString("en-US")}`

const kindStatus = (migration: V2Migration, kind: MigrationItemKind): Status => {
	const { created, compared, differs, accepted } = kindResult(migration, kind)
	if (compared < created) {
		if (migration.next_step.code !== "checking") return { label: "Waiting", variant: "muted" }
		return compared === 0
			? { label: "Up next", variant: "muted" }
			: { label: "Comparing", variant: "done" }
	}
	if (differs > 0) return { label: differLabel(differs), variant: "warn" }
	return accepted > 0 ? { label: "Accepted", variant: "muted" } : { label: "Same", variant: "ok" }
}

/** "6 of 6, at most 1.7% apart", "4 of 6 compared, 1 differs". */
const kindDetail = (migration: V2Migration, kind: MigrationItemKind, apart: string | null): string => {
	const { created, compared, matches, differs, accepted } = kindResult(migration, kind)
	const isDone = compared === created
	return Arr.join(
		[
			isDone ? ratio(matches, created) : `${ratio(compared, created)} compared`,
			...(!isDone && differs > 0 ? [differLabel(differs)] : []),
			...(accepted > 0 ? [`${accepted.toLocaleString("en-US")} different, accepted`] : []),
			...(differs === 0 && accepted === 0 ? Arr.fromNullishOr(apart) : []),
		],
		", ",
	)
}

const ShowAll = (h: H, total: number) =>
	h.div
		.class("border-t border-border px-1.5 py-1.5")
		.children(
			Button(h, { variant: "ghost", size: "sm" }, [`Show all ${total.toLocaleString("en-US")}`]).on(
				"click",
				MigrationMessage.ClickedAllResults(),
			),
		)

const KindRow = (h: H, state: PageState, migration: V2Migration, kind: MigrationItemKind, all: Reads) => {
	const reads = Arr.filter(all, (entry) => entry.args.kind === kind)
	const items = sortedResults(itemsOf(reads))
	const cursor = nextCursorOf(reads)
	const failure = readFailure(reads)
	const { compared } = kindResult(migration, kind)
	const open = state.model.openResult?.row === kind ? state.model.openResult : null
	const shown = open?.isAll === true ? items : Arr.take(items, SHOWN)
	const failed =
		failure !== null &&
		ErrorState(h, {
			failure,
			title: `Couldn't load the ${KIND_NOUN[kind][1]}`,
			variant: "row",
			onRetry: MigrationMessage.ClickedRetry(),
		})
	return OpenRow(h, {
		id: `migration-result-${kind}`,
		isOpen: open !== null && compared > 0,
		canOpen: compared > 0,
		onToggle: MigrationMessage.ToggledResult({ row: kind }),
		mark: KindIcon(h, kind),
		title: KIND_LABEL[kind],
		detail: kindDetail(
			migration,
			kind,
			// Only once all of them are read, so the figure holds for every one.
			kind === "dashboard" && cursor === null ? apartLabel(items) : null,
		),
		trailing: StatusBadge(h, kindStatus(migration, kind)),
		body: () => [
			VStack(h, { gap: "2", className: "w-full" }).children(
				RowBox(h).children(
					items.length > 0
						? ComparisonTable(h, Arr.map(shown, itemComparison), {
								label: KIND_LABEL[kind],
								nameHead: Str.capitalize(KIND_NOUN[kind][0]),
								toolHead: toolHeadOf(
									migration,
									Arr.map(items, ({ tool }) => tool),
								),
								detailHead: kind === "dashboard" ? "Number furthest apart" : undefined,
							})
						: isReading(reads) && SkeletonList(h, { rows: 3, label: "Loading the numbers" }),
					failed,
					open?.isAll !== true && items.length > SHOWN && ShowAll(h, compared),
				),
				// A page is filled by name, so the first ones may hold little that is compared yet.
				(open?.isAll === true || items.length <= SHOWN) &&
					cursor !== null &&
					ListFooter(h, {
						shown: items.length,
						total: compared,
						noun: "entries",
						singular: "entry",
						hasMore: true,
						isLoading: isReading(reads),
						onLoadMore: MigrationMessage.ClickedMoreResults({ cursor }),
					}),
			),
		],
	})
}

const StatusBadge = (h: H, { label, variant }: Status) => Badge(h, { variant }).children(label)

const historyStatus = ({ differs, open }: HistoryResult): Status => {
	if (differs > 0) return { label: differLabel(differs), variant: "warn" }
	return open > 0 ? { label: "Counting", variant: "done" } : { label: "Same", variant: "ok" }
}

/** "28 of 30 the same, not Dec 5 and Dec 9", "10 of 30 the same, 20 not counted yet". */
const daysLabel = ({ days, same, open, differing }: SignalResult): string => {
	const named = Arr.map(Arr.take(differing, DAYS_NAMED), (day) =>
		// A day of the import is a UTC day.
		formatDateInTimezone(`${day}T00:00:00Z`, { timeZone: "UTC", withYear: false }),
	)
	const rest = Num.subtract(differing.length, named.length)
	return Arr.join(
		[
			`${ratio(same, days)} the same`,
			...(named.length > 0
				? [`not ${Arr.join(named, ", ")}${rest > 0 ? ` and ${rest} more` : ""}`]
				: []),
			...(open > 0 ? [`${open.toLocaleString("en-US")} not counted yet`] : []),
		],
		", ",
	)
}

const HistoryRow = (
	h: H,
	state: PageState,
	migration: V2Migration,
	result: HistoryResult | null,
	read: MigrationQueries["days"],
) => {
	const signals = signalResults(latestValueOf(read) ?? [])
	const failure = failureOf(read)
	const isKnown = result !== null
	return OpenRow(h, {
		id: "migration-result-history",
		isOpen: state.model.openResult?.row === "history" && (isKnown || failure !== null),
		canOpen: isKnown || failure !== null,
		onToggle: MigrationMessage.ToggledResult({ row: "history" }),
		mark: Icon(h, "HistoryIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
		title: "Imported history",
		detail: isKnown
			? `${result.same.toLocaleString("en-US")} of ${countLabel(result.days, "day")}`
			: failure !== null
				? "Couldn't be loaded"
				: "Loading",
		trailing: isKnown && StatusBadge(h, historyStatus(result)),
		body: () => [
			RowBox(h).children(
				failure !== null && !isKnown
					? ErrorState(h, {
							failure,
							title: "Couldn't load the days",
							variant: "row",
							onRetry: MigrationMessage.ClickedRetry(),
						})
					: ComparisonTable(
							h,
							Arr.map(signals, (signal) => ({
								key: `${signal.tool}/${signal.signal}`,
								mark: ToolMark(h, signal.tool, toolNameOf(migration, signal.tool)),
								name: SIGNAL_LABEL[signal.signal],
								href: null,
								detail: daysLabel(signal),
								...(signal.open === signal.days
									? { expected: NONE, actual: NONE, difference: "Counting" }
									: {
											expected: formatNumber(signal.expected),
											actual: formatNumber(signal.actual),
											difference: differenceLabel(signal.expected, signal.actual),
										}),
								matches: signal.differing.length === 0,
								isCompared: signal.open < signal.days,
							})),
							{
								label: "Imported history",
								nameHead: "Records",
								toolHead: toolHeadOf(
									migration,
									Arr.map(signals, ({ tool }) => tool),
								),
								detailHead: "Days",
							},
						),
			),
		],
	})
}

export const ResultsPanel = (
	h: H,
	state: PageState,
	migration: V2Migration,
	queries: MigrationQueries,
): Part => {
	const days = latestValueOf(queries.days)
	const history = days === null ? null : historyResult(days)
	const hasHistory = importedHistory(migration) && (days === null || history !== null)
	return Panel(h)
		.attr("aria-label", "What the check found")
		.children(
			PanelHeader(h, {
				title: resultTitle(migration, hasHistory ? (history ?? "unknown") : null),
				description: resultDescription(itemsOf(queries.compared), state.clock),
			}),
			RowList(h, [
				...(hasHistory ? [HistoryRow(h, state, migration, history, queries.days)] : []),
				...Arr.map(resultKinds(migration), (kind) =>
					KindRow(h, state, migration, kind, queries.compared),
				),
			]),
		)
}
