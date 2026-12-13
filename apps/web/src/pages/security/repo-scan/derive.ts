// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the repository scan pages read off their queries and Model, as `page/security/repo-scan/derive`. */
import {
	REPO_SCAN_FINDING_REASON_MAX_LENGTH,
	type RepoScanFindingsResponse,
	type RepoScanFindingView,
	type RepoScanRepositoriesResponse,
	type RepoScanRepository,
	type RepoScanSummary,
	type VcsRepositoryId,
} from "@maple/domain/http"
import type { RepoScanFindingKind } from "@maple/domain/repo-scan"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Duration, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	type PendingScan,
	type RepoScanModel,
	type StatusFilter,
	StatusFilter as StatusFilterSchema,
} from "./messages"

export const STATUS_FILTERS: ReadonlyArray<StatusFilter> = StatusFilterSchema.literals

export const STATUS_FILTER_LABEL = {
	open: "Open",
	dismissed: "Dismissed",
	accepted_risk: "Accepted risk",
	fixed: "Fixed",
	all: "All",
} satisfies Record<StatusFilter, string>

export const KIND_NOUN = {
	secret: { one: "secret", many: "secrets" },
	misconfiguration: { one: "misconfiguration", many: "misconfigurations" },
} satisfies Record<RepoScanFindingKind, { one: string; many: string }>

/** A scan someone asked for is polled for this long, then left to the next visit. */
export const SCAN_POLL_LIMIT = Duration.minutes(5)

export const PAGE_ROWS = 100

export const ALL_REPOSITORIES = "all"

type Slot<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** What the page reads: the org's rollout, its kind and the two queries. */
export type RepoScanData = Readonly<{
	kind: RepoScanFindingKind
	/** The org is in the `securityPosture` rollout; without it nothing is read. */
	isEnabled: boolean
	repositories: Slot<RepoScanRepositoriesResponse>
	findings: Slot<RepoScanFindingsResponse>
}>

const valueOf = <A>(slot: Slot<A>): A | null => (AsyncResult.isSuccess(slot) ? slot.value : null)

const failureOf = <A>(slot: Slot<A>): LoadFailure | null =>
	AsyncResult.matchWithError(slot, {
		onInitial: () => null,
		onSuccess: () => null,
		onError: (error): LoadFailure | null => error,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
	})

export const repositoriesOf = (data: RepoScanData): ReadonlyArray<RepoScanRepository> =>
	valueOf(data.repositories)?.repositories ?? []

/** False on a deployment without the repository sandbox: nothing is scanned and Scan now is hidden. */
export const scanAvailableOf = (data: RepoScanData): boolean =>
	valueOf(data.repositories)?.scanAvailable ?? true

/**
 * How much history a secret scan read, for the scan line. Null for a misconfiguration page or a
 * scan that has not run gitleaks yet. `isPartial` marks the ones that left history unread.
 */
export const secretCoverageOf = (
	scan: RepoScanSummary,
): Readonly<{ label: string; isPartial: boolean }> | null => {
	switch (scan.secretStatus) {
		case null:
			return scan.secretMode === null
				? null
				: { label: scan.secretMode === "full" ? "full history" : "new commits", isPartial: false }
		case "complete":
			return {
				label: scan.secretMode === "incremental" ? "new commits" : "full history",
				isPartial: false,
			}
		case "truncated":
			return { label: "more secrets than a scan keeps", isPartial: true }
		case "timed_out":
			return {
				label:
					scan.secretMode === "full"
						? "history too large to scan fully"
						: "new commits partly read",
				isPartial: true,
			}
		case "skipped":
			return { label: "secret scan paused", isPartial: true }
	}
}

export const allFindingsOf = (data: RepoScanData): ReadonlyArray<RepoScanFindingView> =>
	valueOf(data.findings)?.findings ?? []

export type PageState =
	| Readonly<{ _tag: "Disabled" }>
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "NotConnected" }>
	| Readonly<{
			_tag: "Ready"
			repositories: ReadonlyArray<RepoScanRepository>
			findings: ReadonlyArray<RepoScanFindingView>
	  }>

/** Either read failing fails the page; it shows once both are in. */
export const pageStateOf = (data: RepoScanData): PageState => {
	if (!data.isEnabled) return { _tag: "Disabled" }
	const failure = failureOf(data.repositories) ?? failureOf(data.findings)
	if (failure !== null) return { _tag: "Failed", failure }
	const repositories = valueOf(data.repositories)
	const findings = valueOf(data.findings)
	if (repositories === null || findings === null) return { _tag: "Loading" }
	if (repositories.repositories.length === 0) return { _tag: "NotConnected" }
	return { _tag: "Ready", repositories: repositories.repositories, findings: findings.findings }
}

export const statusFilterOf = (model: RepoScanModel): StatusFilter =>
	Option.getOrElse(
		Arr.findFirst(STATUS_FILTERS, (status) => status === model.status),
		(): StatusFilter => "open",
	)

export const repositoryFilterOf = (data: RepoScanData, model: RepoScanModel): VcsRepositoryId | null =>
	Option.getOrNull(
		Option.map(
			Arr.findFirst(repositoriesOf(data), (repository) => repository.id === model.repository),
			(repository) => repository.id,
		),
	)

/** The table's rows: the server's order (worst first) under the two filters. */
export const filteredFindings = (
	findings: ReadonlyArray<RepoScanFindingView>,
	status: StatusFilter,
	repositoryId: VcsRepositoryId | null,
): ReadonlyArray<RepoScanFindingView> =>
	Arr.filter(
		findings,
		(finding) =>
			(status === "all" || finding.status === status) &&
			(repositoryId === null || finding.repositoryId === repositoryId),
	)

export const openCountOf = (repository: RepoScanRepository, kind: RepoScanFindingKind): number =>
	kind === "secret" ? repository.openSecrets : repository.openMisconfigurations

export const isScanPending = (model: RepoScanModel, repositoryId: VcsRepositoryId): boolean =>
	Arr.contains(model.requestingScans, repositoryId) ||
	Arr.some(model.pendingScans, (pending) => pending.repositoryId === repositoryId)

const isSettled = (pending: PendingScan, repositories: ReadonlyArray<RepoScanRepository>): boolean =>
	Option.exists(
		Arr.findFirst(repositories, (repository) => repository.id === pending.repositoryId),
		({ latestScan: scan }) =>
			scan !== null && scan.id !== pending.previousScanId && scan.status !== "running",
	)

/** The scans still to poll for, and whether any finished (so the findings are read again). */
export const settlePendingScans = (
	pendingScans: ReadonlyArray<PendingScan>,
	repositories: ReadonlyArray<RepoScanRepository>,
): Readonly<{ pending: ReadonlyArray<PendingScan>; hasSettled: boolean }> => {
	const pending = Arr.filter(pendingScans, (scan) => !isSettled(scan, repositories))
	return { pending, hasSettled: pending.length < pendingScans.length }
}

export const unexpiredScans = (
	pendingScans: ReadonlyArray<PendingScan>,
	nowMs: number,
): ReadonlyArray<PendingScan> =>
	Arr.filter(
		pendingScans,
		(scan) => Num.subtract(nowMs, scan.requestedAtMs) < Duration.toMillis(SCAN_POLL_LIMIT),
	)

/** Each repository's latest scan, as one key: it changes whenever a scan starts or settles. */
export const scansKeyOf = (data: RepoScanData): string =>
	Arr.join(
		Arr.map(
			repositoriesOf(data),
			(repository) =>
				`${repository.id}:${repository.latestScan?.id ?? ""}:${repository.latestScan?.status ?? ""}`,
		),
		",",
	)

export const selectedFindingOf = (data: RepoScanData, model: RepoScanModel): RepoScanFindingView | null =>
	model.selectedId === null
		? null
		: Option.getOrNull(Arr.findFirst(allFindingsOf(data), (finding) => finding.id === model.selectedId))

export const reasonErrorOf = (reason: string): string | null =>
	Str.trim(reason) === ""
		? "Add a reason. It is shown on the finding with your name."
		: reason.length > REPO_SCAN_FINDING_REASON_MAX_LENGTH
			? `Keep the reason under ${REPO_SCAN_FINDING_REASON_MAX_LENGTH} characters.`
			: null

/** A commit as its first seven characters, as GitHub abbreviates it. */
export const shortSha = (sha: string): string => Str.slice(0, 7)(sha)

/** `path:12` or `path:12-14`; just the path when the scanner named no line. */
export const locationOf = (finding: RepoScanFindingView): string =>
	finding.startLine === null
		? finding.filePath
		: finding.endLine === null || finding.endLine === finding.startLine
			? `${finding.filePath}:${finding.startLine}`
			: `${finding.filePath}:${finding.startLine}-${finding.endLine}`

/**
 * The file on GitHub at the commit that shows it: a secret where it was committed (it may be gone
 * since), a misconfiguration at the last scan that saw it.
 */
export const fileHrefOf = (finding: RepoScanFindingView): string | null => {
	if (finding.repositoryHtmlUrl === null) return null
	const sha = finding.kind === "secret" ? (finding.commitSha ?? finding.lastSeenSha) : finding.lastSeenSha
	const path = Arr.join(Arr.map(Str.split("/")(finding.filePath), encodeURIComponent), "/")
	const lines =
		finding.startLine === null
			? ""
			: finding.endLine === null || finding.endLine === finding.startLine
				? `#L${finding.startLine}`
				: `#L${finding.startLine}-L${finding.endLine}`
	return `${finding.repositoryHtmlUrl}/blob/${sha}/${path}${lines}`
}
