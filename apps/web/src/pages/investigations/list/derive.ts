/** The investigations list's pure reads: which rows show, their order, the strip's numbers. */
import type { V2Investigation } from "@maple/domain/http/v2"
import { toEpochMs } from "@maple/ui/lib/time-format"
import {
	investigationKindKey,
	matchesQuery,
	sortInvestigations,
	type InvestigationKindKey,
} from "@maple/web-data/investigations/display"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { InvestigationsSearch } from "../../../route/search"
import type { InvestigationPage } from "../../../queries/investigations"

export type Search = typeof InvestigationsSearch.Type
export type HubView = "active" | "history"

export const HUB_VIEWS: ReadonlyArray<HubView> = ["active", "history"]
export const viewOf = (search: Search): HubView => search.view ?? "active"

const ACTIVE: ReadonlyArray<V2Investigation["status"]> = ["investigating", "diagnosed"]
export const isActive = (investigation: V2Investigation) => ACTIVE.includes(investigation.status)

/** Every loaded page, deduped by id in page order. */
export const allOf = (pages: ReadonlyArray<InvestigationPage>): ReadonlyArray<V2Investigation> =>
	Arr.dedupeWith(
		Arr.flatMap(pages, (page) => page.data),
		(left, right) => left.id === right.id,
	)

export const isFilteredOf = (search: Search): boolean =>
	Str.trim(search.q ?? "").length > 0 || search.kind !== undefined

/** The rows of the view on screen, filtered by kind and search, in the picked order. */
export const visibleOf = (search: Search, all: ReadonlyArray<V2Investigation>) => {
	const view = viewOf(search)
	const query = search.q ?? ""
	const filtered = Arr.filter(
		all,
		(investigation) =>
			(view === "active" ? isActive(investigation) : !isActive(investigation)) &&
			(search.kind === undefined || investigationKindKey(investigation.subject) === search.kind) &&
			matchesQuery(investigation, query),
	)
	return sortInvestigations(filtered, search.sort ?? "updated", search.dir ?? "desc")
}

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** The triage strip's numbers, from the fetched pages. */
export const triageStatsOf = (all: ReadonlyArray<V2Investigation>, nowMs: number) => {
	const review = Arr.filter(all, (entry) => entry.status === "diagnosed")
	const cutoff = Num.subtract(nowMs, DAY_MS)
	return {
		running: Arr.filter(all, (entry) => entry.status === "investigating").length,
		review: review.length,
		resolved: Arr.filter(
			all,
			(entry) => entry.status === "resolved" && toEpochMs(entry.updated_at) >= cutoff,
		).length,
		critical: Arr.filter(review, (entry) => (entry.severity ?? entry.snapshot.severity) === "critical")
			.length,
	}
}

export const KIND_FILTER_LABEL = {
	all: "All kinds",
	alert: "Alerts",
	error: "Errors",
	anomaly: "Anomalies",
	question: "Questions",
	verification: "Fix checks",
} as const satisfies Record<InvestigationKindKey | "all", string>

export const KIND_FILTER_VALUES: ReadonlyArray<InvestigationKindKey | "all"> = [
	"all",
	"alert",
	"error",
	"anomaly",
	"question",
	"verification",
]

export const asKind = (value: string): Option.Option<InvestigationKindKey> =>
	Arr.findFirst(
		KIND_FILTER_VALUES,
		(kind): kind is InvestigationKindKey => kind !== "all" && kind === value,
	)

export const SORT_OPTIONS = [
	{ value: "updated:desc", label: "Newest first" },
	{ value: "updated:asc", label: "Oldest first" },
	{ value: "severity:desc", label: "Most severe" },
	{ value: "confidence:desc", label: "Most confident" },
] as const

export const sortValueOf = (search: Search): string => `${search.sort ?? "updated"}:${search.dir ?? "desc"}`

/** The search a picked sort writes: the default key and direction leave the URL. */
export const sortSearchOf = (value: string): Pick<Search, "sort" | "dir"> => {
	const [key, direction] = Str.split(":")(value)
	return {
		sort: key === "severity" || key === "confidence" ? key : undefined,
		dir: direction === "desc" ? undefined : "asc",
	}
}
