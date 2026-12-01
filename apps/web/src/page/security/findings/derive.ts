import {
	AlertDestinationId,
	DEFAULT_SECURITY_DUE_DAYS,
	SECURITY_FINDING_STATUSES,
	type SecurityFindingDue,
	SecurityFindingDueDays,
	type SecurityFindingOwnerOption,
	type SecurityFindingPolicy,
	SECURITY_SEVERITY_FLOORS,
	type SecurityFindingEntry,
	type SecurityFindingSourceSummary,
	type SecurityFindingStatus,
	type SecurityFindingsListRequest,
	SecuritySeverityFloor,
} from "@maple/domain/http"
import { UserId } from "@maple/primitives"
import { SECURITY_AREAS, type SecurityArea, SecurityAreaLiteral } from "@maple/domain/mcp-outputs"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { dueOf, isOverdue } from "@maple/domain/security-finding-due"
import { Array as Arr, DateTime, Option, Schema, String as Str } from "effect"
import { AsyncData } from "foldkit"
import { AppRoute, hrefOf } from "../../../route"
import type { DueSeverity, FindingsPage, Model, PolicyDraft, Search } from "./model"

// Pure readings of All findings: the URL's filters as a request, the page's state, and the words
// and links each row shows.

const isSource = Schema.is(SecurityAreaLiteral)
const isSeverity = Schema.is(SecuritySeverityFloor)
const isUserId = Schema.is(UserId)
const isStatus = Schema.is(Schema.Literals([...SECURITY_FINDING_STATUSES, "all"]))

/** Each source's name. Adding a source is one entry here and one in `linkHref`. */
export const SOURCE_LABEL = {
	code: "Code",
	dependencies: "Dependencies",
	exposure: "Exposure",
	runtimes: "Runtimes",
	cloud: "Cloud",
	devices: "Devices",
} satisfies Record<SecurityArea, string>

export const SOURCES: ReadonlyArray<SecurityArea> = SECURITY_AREAS

export const SEVERITY_FLOOR_LABEL = {
	critical: "Critical",
	high: "High or worse",
	medium: "Medium or worse",
	low: "Low or worse",
} satisfies Record<SecuritySeverityFloor, string>

export const SEVERITY_FLOORS = SECURITY_SEVERITY_FLOORS

export const STATUS_LABEL = {
	open: "Open",
	fixed: "Fixed",
	dismissed: "Dismissed",
	accepted_risk: "Accepted risk",
} satisfies Record<SecurityFindingStatus, string>

export type StatusFilter = SecurityFindingStatus | "all"
export const STATUS_FILTERS: ReadonlyArray<StatusFilter> = [...SECURITY_FINDING_STATUSES, "all"]
export const statusFilterLabel = (status: StatusFilter): string =>
	status === "all" ? "Any status" : STATUS_LABEL[status]

/** The longest search the API takes. */
export const SEARCH_MAX_LENGTH = 200

/** The status the list shows: the URL's, else open. */
export const statusOf = (search: Search): StatusFilter => (isStatus(search.status) ? search.status : "open")

/** The owner the URL filters by; an id that is not a user id is dropped. */
export const ownerFilterOf = (search: Search): SecurityFindingsListRequest["owner"] => {
	const owner = search.owner
	if (owner === "mine" || owner === "unassigned") return owner
	return isUserId(owner) ? owner : undefined
}

/** The list request the URL's filters ask for; a value that names nothing is dropped. */
export const listRequestOf = (search: Search): SecurityFindingsListRequest => {
	const q = Str.slice(0, SEARCH_MAX_LENGTH)(Str.trim(search.q ?? ""))
	return {
		status: statusOf(search),
		...(isSource(search.source) ? { sources: [search.source] } : undefined),
		...(isSeverity(search.severity) ? { severity: search.severity } : undefined),
		...(q !== "" ? { search: q } : undefined),
		...(ownerFilterOf(search) === undefined ? undefined : { owner: ownerFilterOf(search) }),
		...(search.overdue === "1" ? { overdue: true } : undefined),
	}
}

export const isFiltered = (search: Search): boolean =>
	search.source !== undefined ||
	search.severity !== undefined ||
	search.status !== undefined ||
	search.q !== undefined ||
	search.owner !== undefined ||
	search.overdue !== undefined

/** Where a finding opens: its source's own page, at the finding when that page has an address for it. */
export const linkHref = (entry: SecurityFindingEntry): string => {
	const link = entry.link
	switch (link._tag) {
		case "code":
			return hrefOf(
				AppRoute.SecurityFinding({ targetId: link.targetId, fingerprint: link.fingerprint }),
			)
		case "dependencies":
			return hrefOf(AppRoute.SecurityDependencies({ search: { repo: link.repositoryId } }))
		case "exposure":
			return hrefOf(AppRoute.SecurityExposure())
		case "runtimes":
			return hrefOf(AppRoute.SecurityRuntimes())
		case "cloud":
			return hrefOf(
				AppRoute.SecurityCloudFinding({
					search: {
						connection: link.connectionId,
						region: link.region,
						source: link.source,
						id: link.findingId,
					},
				}),
			)
		case "devices":
			return hrefOf(AppRoute.SecurityDevices())
	}
}

/** A finding's key on the page: keys are unique per source. */
export const rowKeyOf = (entry: SecurityFindingEntry): string => `${entry.source}:${entry.findingKey}`

export const findingsOf = (
	model: Pick<Model, "firstPage" | "laterPages">,
): ReadonlyArray<SecurityFindingEntry> | null =>
	AsyncData.matchData(model.firstPage.data, {
		onEmpty: () => null,
		onFailure: () => null,
		onData: (first) =>
			Arr.dedupeWith(
				[...first.findings, ...Arr.flatMap(model.laterPages.pages, (page) => page.findings)],
				(a, b) => rowKeyOf(a) === rowKeyOf(b),
			),
	})

/** Where the next page starts; null on the last page. */
export const nextOffsetOf = (model: Pick<Model, "firstPage" | "laterPages">): number | null =>
	Option.match(Arr.last(model.laterPages.pages), {
		onNone: () =>
			AsyncData.matchData(model.firstPage.data, {
				onEmpty: () => null,
				onFailure: () => null,
				onData: (page) => page.nextOffset,
			}),
		onSome: (page) => page.nextOffset,
	})

export type Screen =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Forbidden" }>
	| Readonly<{ _tag: "Disabled" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; page: FindingsPage }>

export const screenOf = (model: Pick<Model, "firstPage">): Screen =>
	AsyncData.matchData(model.firstPage.data, {
		onEmpty: (): Screen => ({ _tag: "Loading" }),
		onFailure: (failure): Screen =>
			failure.code === "security_findings_forbidden"
				? { _tag: "Forbidden" }
				: failure.code === "security_posture_disabled"
					? { _tag: "Disabled" }
					: { _tag: "Failed", failure },
		onData: (page): Screen => ({ _tag: "Loaded", page }),
	})

/** Sources that have nothing to read yet: not enabled for the org, or nothing connected. */
export const notSetUpOf = (
	sources: ReadonlyArray<SecurityFindingSourceSummary>,
): ReadonlyArray<SecurityFindingSourceSummary> =>
	Arr.filter(sources, (source) => source.state === "not_enabled" || source.state === "not_connected")

/** Sources that could not be read this time: their findings are missing from the list. */
export const unreadOf = (
	sources: ReadonlyArray<SecurityFindingSourceSummary>,
): ReadonlyArray<SecurityFindingSourceSummary> =>
	Arr.filter(sources, (source) => source.state === "unavailable" || source.state === "forbidden")

/** "Code (12)": a source's name and how many findings matched, for the source filter. */
export const sourceOptionLabel = (
	source: SecurityArea,
	sources: ReadonlyArray<SecurityFindingSourceSummary>,
): string =>
	Option.match(
		Arr.findFirst(sources, (summary) => summary.source === source),
		{
			onNone: () => SOURCE_LABEL[source],
			onSome: (summary) => `${SOURCE_LABEL[source]} (${summary.matched})`,
		},
	)

/** "Cloud and Devices", for the line naming sources not set up. */
export const sourceNames = (sources: ReadonlyArray<SecurityFindingSourceSummary>): string => {
	const names = Arr.map(sources, (source) => SOURCE_LABEL[source.source])
	const last = Arr.last(names)
	return names.length < 2 || Option.isNone(last)
		? Arr.join(names, "")
		: `${Arr.join(Arr.dropRight(names, 1), ", ")} and ${last.value}`
}

/** A row's issue: the list's, under this page's own creates and unlinks. */
export const rowTicketOf = (
	entry: SecurityFindingEntry,
	model: Pick<Model, "tickets">,
): SecurityFindingEntry["ticket"] => {
	const local = model.tickets[rowKeyOf(entry)]
	return local === undefined ? entry.ticket : local
}

/** A row's owner, due date and overdue flag: the list's, under this page's own writes. */
export const triageOf = (
	entry: SecurityFindingEntry,
	model: Pick<Model, "overrides" | "policy" | "nowMs">,
): Readonly<{ owner: SecurityFindingEntry["owner"]; due: SecurityFindingDue | null; overdue: boolean }> => {
	const override = model.overrides[rowKeyOf(entry)]
	if (override === undefined) return { owner: entry.owner, due: entry.due, overdue: entry.overdue }
	const days = model.policy?.dueDays ?? DEFAULT_SECURITY_DUE_DAYS
	const due = dueOf(entry, override.dueAt, days)
	return { owner: override.owner, due, overdue: isOverdue(entry.status, due, model.nowMs) }
}

/** A member's name, else their email; "Former member" only once the member list has loaded. */
export const ownerLabel = (
	userId: string | null,
	owners: ReadonlyArray<SecurityFindingOwnerOption> | null,
): string =>
	owners === null
		? "Assigned"
		: Option.match(
				Arr.findFirst(owners, (owner) => owner.userId === userId),
				{
					onNone: () => "Former member",
					onSome: (owner) => owner.name ?? owner.email,
				},
			)

/** `YYYY-MM-DD` in UTC, the value a date input holds. */
export const isoDayOf = (ms: number): string => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(ms))

/** A date input's day as epoch ms at its last UTC millisecond, so a finding is due all that day. */
export const dayToMs = (value: string): number | null =>
	/^\d{4}-\d{2}-\d{2}$/.test(value)
		? Option.match(DateTime.make(`${value}T23:59:59.999Z`), {
				onNone: () => null,
				onSome: DateTime.toEpochMillis,
			})
		: null

const DAY_MS = 24 * 60 * 60 * 1000

/** "Due in 3d", "Due today", "4d overdue": how a due date reads beside its date. */
export const dueRelative = (dueAt: number, nowMs: number): string => {
	const days = Math.floor((dueAt - nowMs) / DAY_MS)
	if (dueAt <= nowMs) return `${Math.max(1, Math.ceil((nowMs - dueAt) / DAY_MS))}d overdue`
	return days === 0 ? "Due today" : `Due in ${days}d`
}

export const DUE_SEVERITIES: ReadonlyArray<DueSeverity> = ["critical", "high", "medium", "low"]

export const draftOf = (policy: SecurityFindingPolicy): PolicyDraft => ({
	critical: `${policy.dueDays.critical}`,
	high: `${policy.dueDays.high}`,
	medium: `${policy.dueDays.medium}`,
	low: `${policy.dueDays.low}`,
	destinationIds: policy.overdueDestinationIds,
})

const isDueDays = Schema.is(SecurityFindingDueDays)
const isDestinationId = Schema.is(AlertDestinationId)

/** The draft as a policy, or null while a field is not a whole number of days in range. */
export const policyOfDraft = (draft: PolicyDraft): SecurityFindingPolicy | null => {
	const dueDays = {
		critical: Number(draft.critical),
		high: Number(draft.high),
		medium: Number(draft.medium),
		low: Number(draft.low),
	}
	return isDueDays(dueDays)
		? { dueDays, overdueDestinationIds: Arr.filter(draft.destinationIds, isDestinationId) }
		: null
}
