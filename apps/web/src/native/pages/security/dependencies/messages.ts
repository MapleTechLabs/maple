// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Dependencies page's messages. */
import { DependencyFindingId, DependencyFindingTriageStatus } from "@maple/domain/dependency-scan"
import { DependencyFindingView, VcsRepositoryId } from "@maple/domain/http"
import { UiSchema } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"

export const DependenciesMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedScanNow: { repositoryId: VcsRepositoryId },
	SucceededScanRequest: { repositoryId: VcsRepositoryId },
	FailedScanRequest: { repositoryId: VcsRepositoryId, failure: LoadFailure },
	/** While a scan is pending, every 5 s: expired scans are dropped and the repositories read again. */
	TickedScanPoll: { nowMs: Schema.Finite },
	/** The repositories show a pending scan finished: it stops polling and the findings read again. */
	SettledScans: {},
	/** The URL's `?repo=` names no connected repository: it is dropped. */
	FoundUnknownRepository: {},
	PickedStatus: { value: Schema.String },
	/** The scope switcher's pick: "All repositories" or a repository's full name. */
	PickedScope: { label: Schema.String },
	ClickedPackage: { key: Schema.String },
	ClickedShowAllRepositories: { key: Schema.String },
	ClickedShowMoreRows: {},
	ClickedFinding: { findingId: DependencyFindingId },
	/** An advisory link inside a row: it opens OSV, not the row's sheet. */
	ClickedAdvisoryLink: {},
	ClosedSheet: {},
	ChangedReason: { value: Schema.String },
	BlurredReason: {},
	ClickedTriage: { status: DependencyFindingTriageStatus },
	SucceededTriage: { finding: DependencyFindingView },
	FailedTriage: { failure: LoadFailure },
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type DependenciesMessage = typeof DependenciesMessage.Type
