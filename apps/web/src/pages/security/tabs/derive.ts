// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Pure readings of the code audit tabs' reads (Effect UI), as `page/security/tabs/derive`. */
import type {
	GithubIntegrationStatus,
	GithubRepoSummary,
	SecurityAuditFinding,
	SecurityAuditRun,
	SecurityAuditRunDetail,
	SecurityAuditSettings,
	SecurityAuditTarget,
} from "@maple/domain/http"
import type {
	SecurityAuditRunsResponse as RunsResponseSchema,
	SecurityAuditTargetsResponse as TargetsResponseSchema,
} from "@maple/domain/http"
import type { SecurityAuditFindingStatus } from "@maple/domain/security-audit"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketOf, type BucketCounts, countsFromRun, isUnverified, SEVERITY_BUCKETS } from "../kit/findings"
import { type Gate, gateOf, isLive, isSameMonth, locationOf } from "../kit/format"
import type { SecurityFindingsSearch, SecurityRunsSearch } from "../../../route/search"
import type { AllSecurityFindings } from "../../../queries/security-code"

type SecurityAuditTargetsResponse = typeof TargetsResponseSchema.Type
type SecurityAuditRunsResponse = typeof RunsResponseSchema.Type

export type Slot<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** What the three tabs read, as their queries answer it. */
export type TabsData = Readonly<{
	nowMs: number
	findingsSearch: SecurityFindingsSearch
	runsSearch: SecurityRunsSearch
	targets: Slot<SecurityAuditTargetsResponse>
	runs: Slot<SecurityAuditRunsResponse>
	/** Each target's own runs, by target id: its latest run and this month's spend. */
	targetRuns: Slot<Readonly<Record<string, SecurityAuditRunsResponse>>>
	/** Each target's findings, and each target whose read failed, by target id. */
	findings: Slot<AllSecurityFindings>
	/** Each target's latest run with its coverage counts, by run id. */
	latestRuns: Slot<Readonly<Record<string, SecurityAuditRunDetail>>>
	githubStatus: Slot<GithubIntegrationStatus>
	settings: Slot<SecurityAuditSettings>
}>

const dataOf = <A>(slot: Slot<A>): Option.Option<A> =>
	AsyncResult.isSuccess(slot) ? Option.some(slot.value) : Option.none()

export const failureOf = <A>(slot: Slot<A>): LoadFailure | null =>
	AsyncResult.isFailure(slot) ? Option.getOrNull(AsyncResult.error(slot)) : null

/** The repositories Add target offers: the connected installation's active ones. */
export const activeRepositoriesOf = (data: TabsData): ReadonlyArray<GithubRepoSummary> =>
	Option.match(dataOf(data.githubStatus), {
		onNone: () => [],
		onSome: (status) =>
			status.connected ? Arr.filter(status.repositories, (repo) => repo.status === "active") : [],
	})

/** A target's repository by id, "Removed target" once the target is gone. */
export const repositoryOf = (targets: ReadonlyArray<SecurityAuditTarget>, targetId: string): string =>
	Option.match(
		Arr.findFirst(targets, (target) => target.id === targetId),
		{ onNone: () => "Removed target", onSome: (target) => target.repository },
	)

export const targetsOf = (data: TabsData): ReadonlyArray<SecurityAuditTarget> =>
	Option.match(dataOf(data.targets), { onNone: () => [], onSome: (response) => response.targets })

/** Newest first. */
export const runsOf = (data: TabsData): ReadonlyArray<SecurityAuditRun> =>
	Option.match(dataOf(data.runs), {
		onNone: () => [],
		onSome: (response) => [...response.runs].sort((a, b) => Num.subtract(b.startedAt, a.startedAt)),
	})

/** Live runs in either list: polling keeps going while any is. */
export const runningRuns = (data: TabsData): ReadonlyArray<SecurityAuditRun> =>
	Arr.filter(allRuns(data), isLive)

export const latestDetailOf = (data: TabsData, runId: string): SecurityAuditRunDetail | null =>
	Option.getOrNull(Option.flatMap(dataOf(data.latestRuns), (byId) => Option.fromNullishOr(byId[runId])))

/** The page's own gate: a disabled org shows nothing else. */
export const pageGateOf = (data: TabsData): Gate | null => {
	const failure = failureOf(data.targets)
	return failure === null ? null : gateOf(failure)
}

export type FindingsState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Gated"; gate: Gate }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Ready"; findings: ReadonlyArray<SecurityAuditFinding>; isRefreshing: boolean }>

/**
 * The targets' failed findings reads, in target order: a 403 on any of them first, as it gates the
 * whole list, else the first failure.
 */
const findingsFailureOf = (
	targets: ReadonlyArray<SecurityAuditTarget>,
	failed: Readonly<Record<string, LoadFailure>>,
): LoadFailure | null => {
	const failures = Arr.flatMap(targets, (target) =>
		Option.toArray(Option.fromUndefinedOr(failed[target.id])),
	)
	return Option.getOrNull(
		Option.orElse(
			Arr.findFirst(failures, (failure) => gateOf(failure) !== null),
			() => Arr.head(failures),
		),
	)
}

/** Every target's findings as one list; a 403 on any of them gates the whole list. */
export const findingsStateOf = (data: TabsData): FindingsState => {
	const failedState = (failure: LoadFailure): FindingsState => {
		const gate = gateOf(failure)
		return gate === null ? { _tag: "Failed", failure } : { _tag: "Gated", gate }
	}
	const targetsFailure = failureOf(data.targets)
	if (targetsFailure !== null) return failedState(targetsFailure)
	const findingsFailure = failureOf(data.findings)
	if (findingsFailure !== null) return failedState(findingsFailure)
	return Option.match(Option.all([dataOf(data.targets), dataOf(data.findings)]), {
		onNone: (): FindingsState => ({ _tag: "Loading" }),
		onSome: ([{ targets }, { byTarget, failed }]): FindingsState => {
			const failure = findingsFailureOf(targets, failed)
			if (failure !== null) return failedState(failure)
			return Arr.every(targets, (target) => byTarget[target.id] !== undefined)
				? {
						_tag: "Ready",
						findings: Arr.flatMap(targets, (target) => byTarget[target.id]?.findings ?? []),
						isRefreshing: data.findings.waiting,
					}
				: { _tag: "Loading" }
		},
	})
}

/**
 * One target's findings for its row: the list, its gate, or `null` while unread or after a plain
 * failure. Another target's failure leaves this row's counts in place.
 */
export const findingsOfTarget = (
	data: TabsData,
	targetId: string,
): ReadonlyArray<SecurityAuditFinding> | Gate | null => {
	const failure = failureOf(data.findings)
	if (failure !== null) return gateOf(failure)
	return Option.match(dataOf(data.findings), {
		onNone: () => null,
		onSome: ({ byTarget, failed }) => {
			const own = failed[targetId]
			return own === undefined ? (byTarget[targetId]?.findings ?? null) : gateOf(own)
		},
	})
}

export const openConfirmed = (findings: ReadonlyArray<SecurityAuditFinding>) =>
	Arr.filter(findings, (finding) => finding.verdict === "confirmed" && finding.status === "open")

export const openNeedsValidation = (findings: ReadonlyArray<SecurityAuditFinding>) =>
	Arr.filter(findings, (finding) => finding.verdict === "needs_validation" && finding.status === "open")

/** Open leads, worst first: by severity, proven before unverified, unscored last, then newest. */
export const openLeads = (
	findings: ReadonlyArray<SecurityAuditFinding>,
): ReadonlyArray<SecurityAuditFinding> =>
	[...openConfirmed(findings), ...openNeedsValidation(findings)].sort((a, b) => {
		const bySeverity = Num.subtract(
			SEVERITY_BUCKETS.indexOf(bucketOf(a)),
			SEVERITY_BUCKETS.indexOf(bucketOf(b)),
		)
		if (bySeverity !== 0) return bySeverity
		const byVerified = Num.subtract(Number(isUnverified(a)), Number(isUnverified(b)))
		if (byVerified !== 0) return byVerified
		return Num.subtract(b.updatedAt, a.updatedAt)
	})

/** Closed units out of the ledger: what the run got to, whatever it found. */
const CLOSED_UNIT_STATUSES: ReadonlyArray<string> = ["covered", "candidate", "not_applicable", "out_of_scope"]

export const coverageOf = (detail: SecurityAuditRunDetail): Readonly<{ closed: number; total: number }> => ({
	closed: Arr.reduce(CLOSED_UNIT_STATUSES, 0, (sum, status) =>
		Num.sum(sum, detail.unitCounts[status] ?? 0),
	),
	total: detail.unitTotal,
})

type Coverage = Readonly<{ closed: number; total: number; targets: number }>

/** Every target's latest ledger added up; null until one has units. */
export const coverageAcross = (data: TabsData): Coverage | null => {
	const details = Arr.flatMap(targetsOf(data), (target) => {
		const run = latestRunFor(data, target.id)
		const detail = run === undefined ? null : latestDetailOf(data, run.id)
		return detail === null || detail.unitTotal === 0 ? [] : [coverageOf(detail)]
	})
	return details.length === 0
		? null
		: Arr.reduce(
				details,
				{ closed: 0, total: 0, targets: 0 },
				(sum: Coverage, { closed, total }): Coverage => ({
					closed: Num.sum(sum.closed, closed),
					total: Num.sum(sum.total, total),
					targets: Num.increment(sum.targets),
				}),
			)
}

/** Whether every read `coverageAcross` sums has landed: before that, "not mapped" would be a guess. */
export const coverageSettled = (data: TabsData): boolean =>
	Option.isSome(dataOf(data.targets)) &&
	Option.isSome(dataOf(data.runs)) &&
	Arr.every(targetsOf(data), (target) => {
		const run = latestRunFor(data, target.id)
		return run === undefined || latestDetailOf(data, run.id) !== null
	})

/** The API lists at most this many runs per request, newest first. */
export const RUN_LIST_CAP = 50

const targetRunsOf = (data: TabsData, targetId: string): ReadonlyArray<SecurityAuditRun> | null =>
	Option.getOrNull(Option.flatMap(dataOf(data.targetRuns), (byId) => Option.fromNullishOr(byId[targetId])))
		?.runs ?? null

/** Of two copies of one run, the further along: finished beats live, then more agents run. */
const fresher = (a: SecurityAuditRun, b: SecurityAuditRun): SecurityAuditRun =>
	a.finishedAt !== null && b.finishedAt === null
		? a
		: b.finishedAt !== null && a.finishedAt === null
			? b
			: b.invocationsSpent > a.invocationsSpent
				? b
				: a

/** Runs merged by id, the fresher copy kept, newest first. */
const mergeRuns = (lists: ReadonlyArray<ReadonlyArray<SecurityAuditRun>>): ReadonlyArray<SecurityAuditRun> =>
	[
		...Arr.reduce(lists.flat(), new Map<string, SecurityAuditRun>(), (byId, run) => {
			const held = byId.get(run.id)
			return byId.set(run.id, held === undefined ? run : fresher(held, run))
		}).values(),
	].sort((a, b) => Num.subtract(b.startedAt, a.startedAt))

/** A target's runs: its own list and the polled global list together, so neither goes stale. */
export const runsForTarget = (data: TabsData, targetId: string): ReadonlyArray<SecurityAuditRun> =>
	mergeRuns([
		targetRunsOf(data, targetId) ?? [],
		Arr.filter(runsOf(data), (run) => run.targetId === targetId),
	])

export const allRuns = (data: TabsData): ReadonlyArray<SecurityAuditRun> =>
	mergeRuns([runsOf(data), ...Arr.map(targetsOf(data), (target) => targetRunsOf(data, target.id) ?? [])])

export const latestRunFor = (data: TabsData, targetId: string): SecurityAuditRun | undefined =>
	runsForTarget(data, targetId)[0]

/** The Runs tab's rows: one target's runs when narrowed to it, else every run held. */
export const runsForTab = (
	data: TabsData,
): Readonly<{ runs: ReadonlyArray<SecurityAuditRun>; isCapped: boolean }> => {
	const targetId = data.runsSearch.target
	const own = targetId === undefined ? null : targetRunsOf(data, targetId)
	const runs = targetId === undefined ? runsOf(data) : runsForTarget(data, targetId)
	const listed = own ?? Option.getOrNull(dataOf(data.runs))?.runs ?? []
	return { runs, isCapped: listed.length >= RUN_LIST_CAP }
}

/** What a run reported, per severity, from whichever run list carries it; null for members. */
export const runCountsOf = (
	data: TabsData,
	runId: string,
): Readonly<{ buckets: BucketCounts; unverified: number }> | null => {
	const responses: ReadonlyArray<SecurityAuditRunsResponse> = [
		...Option.toArray(dataOf(data.runs)),
		...Option.match(dataOf(data.targetRuns), { onNone: () => [], onSome: Rec.values }),
	]
	return Option.getOrNull(
		Option.map(
			Arr.findFirst(responses, (response) => Option.fromUndefinedOr(response.findingCounts?.[runId])),
			(counts) => ({ buckets: countsFromRun(counts), unverified: counts.unverified }),
		),
	)
}

/** The org's settings once read; null while loading or when the read failed. */
export const settingsOf = (data: TabsData): SecurityAuditSettings | null =>
	Option.getOrNull(dataOf(data.settings))

export type Spend = Readonly<{
	costUsd: number
	tokens: number
	/** Runs this month with no model cost recorded: only their sandbox fees are in `costUsd`. */
	unpriced: number
	/** A target's list hit the cap, so older runs of this month may be missing. */
	isPartial: boolean
}>

/** This month's runs across every target's own list (the global list stops at the cap). */
export const spendThisMonth = (data: TabsData): Spend => {
	const lists = Arr.map(targetsOf(data), (target) => targetRunsOf(data, target.id))
	const isPartial = Arr.some(lists, (runs) => runs === null || runs.length >= RUN_LIST_CAP)
	return Arr.reduce(
		Arr.filter(allRuns(data), (run) => isSameMonth(run.startedAt, data.nowMs)),
		{ costUsd: 0, tokens: 0, unpriced: 0, isPartial },
		(sum: Spend, run): Spend => ({
			costUsd: Num.sum(Num.sum(sum.costUsd, run.costUsd ?? 0), run.sandboxUsd),
			tokens: Num.sum(Num.sum(sum.tokens, run.inputTokens), run.outputTokens),
			unpriced: Num.sum(sum.unpriced, run.costUsd === null ? 1 : 0),
			isPartial: sum.isPartial,
		}),
	)
}

export type StatusTab = NonNullable<SecurityFindingsSearch["status"]>

export const STATUS_TABS: ReadonlyArray<StatusTab> = ["open", "fixed", "dismissed", "accepted_risk", "all"]

export const statusTabOf = (search: SecurityFindingsSearch): StatusTab => search.status ?? "open"

const matchesStatus = (status: SecurityAuditFindingStatus, tab: StatusTab) => tab === "all" || status === tab

export const countForTab = (findings: ReadonlyArray<SecurityAuditFinding>, tab: StatusTab): number =>
	Arr.filter(findings, (finding) => finding.verdict !== "rejected" && matchesStatus(finding.status, tab))
		.length

const matchesQuery = (finding: SecurityAuditFinding, query: string): boolean => {
	if (query === "") return true
	const haystack = Str.toLowerCase(
		Arr.join([finding.record.title, locationOf(finding.record) ?? "", finding.fingerprint], "\n"),
	)
	return Str.includes(Str.toLowerCase(query))(haystack)
}

/** The rows the toolbar leaves before the severity tile: what the tiles count. */
export const toolbarFindings = (
	findings: ReadonlyArray<SecurityAuditFinding>,
	search: SecurityFindingsSearch,
	query: string,
): ReadonlyArray<SecurityAuditFinding> => {
	const tab = statusTabOf(search)
	return Arr.filter(
		findings,
		(finding) =>
			matchesStatus(finding.status, tab) &&
			(search.rejected === true || finding.verdict !== "rejected") &&
			(search.target === undefined || finding.targetId === search.target) &&
			matchesQuery(finding, Str.trim(query)),
	)
}

/** The rows listed: the toolbar's, narrowed to the picked tile. A disproved row stays with "Show rejected". */
export const filteredFindings = (
	findings: ReadonlyArray<SecurityAuditFinding>,
	search: SecurityFindingsSearch,
	query: string,
): ReadonlyArray<SecurityAuditFinding> =>
	Arr.filter(
		toolbarFindings(findings, search, query),
		(finding) =>
			search.severity === undefined ||
			finding.verdict === "rejected" ||
			bucketOf(finding) === search.severity,
	)

/** New: first reported in the last day. */
export const isNewFinding = (finding: SecurityAuditFinding, nowMs: number): boolean =>
	finding.status === "open" &&
	Num.subtract(nowMs, finding.createdAt) < Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** A finding a later run marked fixed that came back. */
export const isReopened = (finding: SecurityAuditFinding): boolean =>
	finding.status === "open" && finding.fixedRunId !== null

export type ResolvedCounts = Readonly<{
	fixed: number
	dismissed: number
	acceptedRisk: number
	total: number
}>

/** Findings no longer open, by how they closed; a disproved one is not counted as resolved. */
export const resolvedCounts = (findings: ReadonlyArray<SecurityAuditFinding>): ResolvedCounts => {
	const fixed = countForTab(findings, "fixed")
	const dismissed = countForTab(findings, "dismissed")
	const acceptedRisk = countForTab(findings, "accepted_risk")
	return { fixed, dismissed, acceptedRisk, total: Num.sum(Num.sum(fixed, dismissed), acceptedRisk) }
}

/** How many findings a run marked fixed (and that have not come back since). */
export const fixedByRun = (findings: ReadonlyArray<SecurityAuditFinding>, runId: string): number =>
	Arr.filter(
		findings,
		(finding) =>
			finding.verdict !== "rejected" && finding.status === "fixed" && finding.fixedRunId === runId,
	).length
