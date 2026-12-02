// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/security/dependencies`: the connected repositories' latest lockfile scans and the vulnerable
 * packages they found. Every finding is read once; the filters narrow it on the client.
 */
import * as Policy from "@maple/domain/policy"
import {
	type DependencyFindingView,
	type DependencyScanRepository,
	DependencyFindingsResponse,
	DependencyScanRepositoriesResponse,
	VcsRepositoryId,
} from "@maple/domain/http"
import {
	DependencyFindingId,
	DependencyFindingTriageStatus,
	DependencyScanId,
} from "@maple/domain/dependency-scan"
import type { LoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Schema } from "effect"
import { nativePageProps } from "../../../context"
import { SecurityDependenciesSearch } from "../../../../route/search"

export const StatusFilter = Schema.Literals(["open", "dismissed", "accepted_risk", "fixed", "all"])
export type StatusFilter = typeof StatusFilter.Type

/** The scope's main view (the matrix, or a repository's upgrade plan), the repositories, or the advisories. */
export const Pane = Schema.Literals(["summary", "repositories", "advisories"])
export type Pane = typeof Pane.Type

/** A scan someone asked for: polled until the repository's latest scan is a newer, finished one. */
export const PendingScan = Schema.Struct({
	repositoryId: VcsRepositoryId,
	requestedAtMs: Schema.Finite,
	/** The latest scan when it was asked for; null before the first. */
	previousScanId: Schema.NullOr(DependencyScanId),
})
export type PendingScan = typeof PendingScan.Type

export const DependenciesProps = nativePageProps({ search: SecurityDependenciesSearch })
export type DependenciesProps = typeof DependenciesProps.Type

export const DependenciesModel = Schema.Struct({
	statusFilter: StatusFilter,
	/** Matrix rows opened to list the repositories that have the package. */
	expandedPackages: Schema.Array(Schema.String),
	/** Opened rows past their first page of repositories, showing every one. */
	fullPackages: Schema.Array(Schema.String),
	/** How many rows the repositories and advisories tables render. */
	shownRows: Schema.Finite,
	/** Repositories whose Scan now request is in flight. */
	requestingScans: Schema.Array(VcsRepositoryId),
	pendingScans: Schema.Array(PendingScan),
	/** The finding the detail sheet shows; it stays while the sheet closes. */
	selectedId: Schema.NullOr(DependencyFindingId),
	isSheetOpen: Schema.Boolean,
	reason: Field.Model,
	isReasonSubmitted: Schema.Boolean,
	savingStatus: Schema.NullOr(DependencyFindingTriageStatus),
})
export type DependenciesModel = typeof DependenciesModel.Type

/** What the views read: the page's state with the reads, the URL's scope and pane, and the grants. */
export type ViewState = DependenciesModel &
	Readonly<{
		nowMs: number
		grants: ReadonlyArray<Policy.PermissionName>
		repositories: ReadonlyArray<DependencyScanRepository>
		findings: ReadonlyArray<DependencyFindingView>
		/** The repository the URL scopes the page to; "all" for every one. */
		scope: string
		pane: Pane
	}>

/** The viewer may change what this page edits (`security:manage`). */
export const canManage = (model: Pick<ViewState, "grants">): boolean =>
	Policy.can(model.grants, "security:manage")

/** The scope and the pane the URL asks for; the repositories table is every repository's alone. */
export const routeOf = (search: SecurityDependenciesSearch): Readonly<{ scope: string; pane: Pane }> => ({
	scope: search.repo ?? "all",
	pane:
		search.view === "advisories"
			? "advisories"
			: search.view === "repositories" && search.repo === undefined
				? "repositories"
				: "summary",
})

export type PageState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "NotConnected" }>
	| Readonly<{
			_tag: "Ready"
			repositories: ReadonlyArray<DependencyScanRepository>
			findings: ReadonlyArray<DependencyFindingView>
			production: DependencyFindingsResponse["production"]
	  }>

export type RepositoriesResponse = DependencyScanRepositoriesResponse
export type FindingsResponse = DependencyFindingsResponse
