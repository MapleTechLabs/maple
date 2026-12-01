import {
	REPO_SCAN_FINDING_REASON_MAX_LENGTH,
	type RepoScanFindingView,
	type RepoScanRepository,
	type RepoScanSummary,
	type VcsRepositoryId,
} from "@maple/domain/http"
import type { RepoScanFindingKind, RepoScanSeverity } from "@maple/domain/repo-scan"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Duration, Option, String as Str } from "effect"
import { AsyncData } from "foldkit"
import type { Model, PendingScan, StatusFilter } from "./model"
import { StatusFilter as StatusFilterSchema } from "./model"

// What the tabs read off their model: the page's state, the filtered rows, pending scans.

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

export const repositoriesOf = (model: Model): ReadonlyArray<RepoScanRepository> =>
	Option.getOrNull(AsyncData.getData(model.repositories.data))?.repositories ?? []

/** False on a deployment without the repository sandbox: nothing is scanned and Scan now is hidden. */
export const scanAvailableOf = (model: Model): boolean =>
	Option.getOrNull(AsyncData.getData(model.repositories.data))?.scanAvailable ?? true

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

export const allFindingsOf = (model: Model): ReadonlyArray<RepoScanFindingView> =>
	Option.getOrNull(AsyncData.getData(model.findings.data))?.findings ?? []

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

const failureOf = <A>(data: AsyncData.AsyncData<A, LoadFailure>): LoadFailure | null =>
	AsyncData.isFailure(data) ? Option.getOrNull(AsyncData.getError(data)) : null

/** Either read failing fails the tab; it shows once both are in. */
export const pageStateOf = (model: Model): PageState => {
	if (!model.isEnabled) return { _tag: "Disabled" }
	const failure = failureOf(model.repositories.data) ?? failureOf(model.findings.data)
	if (failure !== null) return { _tag: "Failed", failure }
	const repositories = Option.getOrNull(AsyncData.getData(model.repositories.data))
	const findings = Option.getOrNull(AsyncData.getData(model.findings.data))
	if (repositories === null || findings === null) return { _tag: "Loading" }
	if (repositories.repositories.length === 0) return { _tag: "NotConnected" }
	return { _tag: "Ready", repositories: repositories.repositories, findings: findings.findings }
}

export const statusFilterOf = (model: Model): StatusFilter =>
	Option.getOrElse(
		Arr.findFirst(STATUS_FILTERS, (status) => status === model.statusSelect.value),
		(): StatusFilter => "open",
	)

export const repositoryFilterOf = (model: Model): VcsRepositoryId | null =>
	Option.getOrNull(
		Option.map(
			Arr.findFirst(
				repositoriesOf(model),
				(repository) => repository.id === model.repositorySelect.value,
			),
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

export type SeverityCounts = Readonly<Record<RepoScanSeverity, number>>

export const openSeverityCounts = (findings: ReadonlyArray<RepoScanFindingView>): SeverityCounts =>
	Arr.reduce<RepoScanFindingView, SeverityCounts>(
		Arr.filter(findings, (finding) => finding.status === "open"),
		{ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
		(counts, finding) => ({ ...counts, [finding.severity]: counts[finding.severity] + 1 }),
	)

export const isScanPending = (model: Model, repositoryId: VcsRepositoryId): boolean =>
	model.requestingScans.includes(repositoryId) ||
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
	Arr.filter(pendingScans, (scan) => nowMs - scan.requestedAtMs < Duration.toMillis(SCAN_POLL_LIMIT))

export const selectedFindingOf = (model: Model): RepoScanFindingView | null =>
	model.selectedId === null
		? null
		: Option.getOrNull(Arr.findFirst(allFindingsOf(model), (finding) => finding.id === model.selectedId))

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
