/** A migration's figures as the page writes them: periods, amounts and usage. */
import type { V2Migration, V2MigrationHistory } from "@maple/domain/http/v2"
import {
	MIGRATION_HISTORY_DAY_OPTIONS,
	type MigrationFileSignal,
	type MigrationHistoryDays,
	type MigrationHistorySignal,
	type MigrationItemKind,
} from "@maple/domain/migration/model"
import { migrationUsageOf } from "@maple/domain/migration/usage"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import { countLabel, formatNumber, formatStorageBytes } from "@maple/ui/lib/format"
import { formatDateInTimezone, formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { Array as Arr, Number as Num, Option, String as Str } from "effect"

export const SIGNAL_LABEL = {
	logs: "Logs",
	traces: "Traces",
	metrics: "Metrics",
	events: "Product events",
	issues: "Errors",
} as const satisfies { readonly [Signal in MigrationFileSignal]: string }

const KIND_NOUN = {
	dashboard: ["dashboard", "dashboards"],
	alert: ["alert", "alerts"],
	slo: ["SLO", "SLOs"],
	monitor: ["monitor", "monitors"],
	issue: ["issue", "issues"],
	other: ["other item", "other items"],
} as const satisfies { readonly [Kind in MigrationItemKind]: readonly [string, string] }

export const KIND_LABEL = {
	dashboard: "Dashboards",
	alert: "Alerts",
	slo: "SLOs",
	monitor: "Monitors",
	issue: "Errors",
	other: "Other",
} as const satisfies { readonly [Kind in MigrationItemKind]: string }

/** "37 dashboards". */
export const kindCount = (count: number, kind: MigrationItemKind): string =>
	countLabel(count, KIND_NOUN[kind][0], KIND_NOUN[kind][1], "en-US")

/** "Sentry, Datadog and PostHog". */
export const listOf = (names: ReadonlyArray<string>): string =>
	Arr.matchRight(names, {
		onEmpty: () => "",
		onNonEmpty: (init, last) => (init.length === 0 ? last : `${Arr.join(init, ", ")} and ${last}`),
	})

export const periodLabel = (days: number): string => (days === 0 ? "None" : countLabel(days, "day"))

/** "410 GB" for what is billed by size, "2M" for product events; null while unknown. */
export const amountLabel = (
	signal: MigrationHistorySignal,
	amount: Readonly<{ records: number | null; bytes: number | null }>,
): string | null => {
	if (signal !== "events" && amount.bytes !== null) return formatStorageBytes(amount.bytes)
	return amount.records === null ? null : formatNumber(amount.records)
}

/** Why a tool hands out no history. The reason comes as a sentence, with or without its full stop. */
export const unavailableLabel = (reason: string): string => `${Str.replace(/\.$/, "")(reason)}.`

/** "$103", "Under $1", "$0"; null while the size is unknown. */
export const usageLabel = (usd: number | null): string | null => {
	if (usd === null) return null
	if (usd === 0) return "$0"
	return usd < 1 ? "Under $1" : `$${Num.round(usd, 0).toLocaleString("en-US")}`
}

/** What a total adds: "About $103", and "Under $1" as it is. */
export const totalUsageLabel = (usd: number): string => {
	const label = usageLabel(usd) ?? ""
	return usd < 1 ? label : `About ${label}`
}

export const toolNameOf = (migration: V2Migration, id: string): string =>
	Option.match(
		Arr.findFirst(migration.tools, (tool) => tool.id === id),
		{ onNone: () => id, onSome: (tool) => tool.name },
	)

/** The names of the tools that are part of the move. */
export const activeToolNames = (migration: V2Migration): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(migration.tools, (tool) => tool.state !== "skipped"),
		(tool) => tool.name,
	)

/** What the tool holds of the row's signal, in records and bytes. */
export const availableOf = (migration: V2Migration, row: V2MigrationHistory) => ({
	records: row.available_records,
	bytes: Option.match(
		Option.flatMap(
			Arr.findFirst(migration.tools, (tool) => tool.id === row.tool),
			(tool) => Arr.findFirst(tool.signals, (signal) => signal.signal === row.signal),
		),
		{ onNone: () => null, onSome: (signal) => signal.bytes },
	),
})

export type PeriodAmount = Readonly<{ records: number | null; bytes: number | null; usageUsd: number | null }>

const UNKNOWN: PeriodAmount = { records: null, bytes: null, usageUsd: null }

/** The days there are to take: what the tool still has and Maple still keeps. */
const historyLimit = (row: V2MigrationHistory): number =>
	Num.min(row.kept_days, row.available_days ?? row.kept_days)

/** Of a chosen period, the days that are imported. */
export const takenDays = (row: V2MigrationHistory, days: number): number => Num.min(days, historyLimit(row))

/** The option that is in effect: a period longer than there is reads as the first one that covers it. */
export const shownPeriod = (row: V2MigrationHistory): MigrationHistoryDays =>
	Option.getOrElse(
		Arr.findFirst(
			MIGRATION_HISTORY_DAY_OPTIONS,
			(days) => days >= historyLimit(row) && days < row.selected_days,
		),
		() => row.selected_days,
	)

/** Why the menu ends before what the tool still has, or null when it does not. */
export const keptNote = (row: V2MigrationHistory): string | null => {
	if (row.available_days !== null && row.available_days <= row.kept_days) return null
	return row.signal === "events"
		? `Maple takes the last ${countLabel(row.kept_days, "day")} of product events.`
		: `Maple keeps ${Str.toLowerCase(SIGNAL_LABEL[row.signal])} for ${countLabel(row.kept_days, "day")}.`
}

/**
 * What `days` of the row's history hold and add. The server's own figures for the period it priced;
 * another period takes its share of what the tool holds, at the organization's retention.
 */
export const periodAmount = (migration: V2Migration, row: V2MigrationHistory, days: number): PeriodAmount => {
	if (days === 0) return { records: 0, bytes: 0, usageUsd: 0 }
	const taken = takenDays(row, days)
	if (row.selected_days > 0 && taken === takenDays(row, row.selected_days))
		return { records: row.records, bytes: row.bytes, usageUsd: row.usage_usd }
	if (row.available_days === null || row.available_days === 0) return UNKNOWN
	const part = Num.divideUnsafe(taken, row.available_days)
	const share = (value: number | null) => (value === null ? null : Num.multiply(value, part))
	const all = availableOf(migration, row)
	const records = share(all.records)
	const bytes = share(all.bytes)
	const usage = migrationUsageOf(
		row.signal,
		{ records: records ?? 0, bytes: bytes ?? 0 },
		{ ...DEFAULT_RETENTION_DAYS, [row.signal]: row.kept_days },
	)
	const isPriced = (row.signal === "events" ? records : bytes) !== null
	return { records, bytes, usageUsd: isPriced ? Num.sum(usage.ingestUsd, usage.storageUsd) : null }
}

export type HistoryOption = Readonly<{
	days: MigrationHistoryDays
	label: string
	/** What it holds and adds: "410 GB, $93". */
	hint: string | undefined
}>

/** The periods to offer: up to the first that covers everything there is to take. */
export const historyOptions = (
	migration: V2Migration,
	row: V2MigrationHistory,
): ReadonlyArray<HistoryOption> => {
	const limit = historyLimit(row)
	// Once the import runs into a missing card, the history can only get shorter.
	const longest = migration.import_started_at === null ? Number.POSITIVE_INFINITY : shownPeriod(row)
	const isOffered = (days: MigrationHistoryDays, index: number) =>
		days <= longest && (MIGRATION_HISTORY_DAY_OPTIONS[Num.decrement(index)] ?? -1) < limit
	return Arr.map(Arr.filter(MIGRATION_HISTORY_DAY_OPTIONS, isOffered), (days) => {
		const amount = periodAmount(migration, row, days)
		const parts = Arr.filter(
			[amountLabel(row.signal, amount), usageLabel(amount.usageUsd)],
			(part): part is string => part !== null,
		)
		return {
			days,
			label: periodLabel(days),
			hint: days === 0 ? "$0" : parts.length === 0 ? undefined : Arr.join(parts, ", "),
		}
	})
}

const PULL_REQUEST_URL =
	/^https:\/\/(?:github\.com\/([^/]+\/[^/]+)\/pull|gitlab\.com\/(.+?)\/-\/merge_requests)\/(\d+)/u

/** The repository and number in a URL of a host whose paths we know. */
const pullRequestParts = (url: string) =>
	Option.map(Str.match(PULL_REQUEST_URL)(url), ([, github, gitlab, number]) => ({
		repository: github ?? gitlab ?? "",
		number: `#${number}`,
	}))

/** "#2184", or null for a host that may name it otherwise. */
export const pullRequestNumber = (url: string): string | null =>
	Option.getOrNull(Option.map(pullRequestParts(url), ({ number }) => number))

/** "acme/shop#2184", or the host and path. */
export const pullRequestLabel = (url: string): string =>
	Option.match(pullRequestParts(url), {
		onNone: () => Str.replace(/^https?:\/\//u, "")(url),
		onSome: ({ repository, number }) => `${repository}${number}`,
	})

/** "Open on GitHub", or a plain name for another host. */
export const openPullRequestLabel = (url: string): string => {
	if (Str.startsWith("https://github.com/")(url)) return "Open on GitHub"
	return Str.startsWith("https://gitlab.com/")(url) ? "Open on GitLab" : "Open pull request"
}

/** "Dec 12" for a UTC day. */
export const dayLabel = (day: string): string =>
	formatDateInTimezone(`${day}T00:00:00Z`, { timeZone: "UTC", withYear: false })

/** When it is now, and where. */
export type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** "14:20" for today, "Dec 12" for a day before it. */
export const momentLabel = (at: string, { nowMs, timeZone }: Clock): string => {
	const day = formatDateInTimezone(at, { timeZone, withYear: false })
	return day === formatDateInTimezone(nowMs, { timeZone, withYear: false })
		? formatTimeInTimezone(at, { timeZone, hourCycle: "h23" })
		: day
}
