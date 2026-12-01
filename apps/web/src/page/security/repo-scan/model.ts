import * as Policy from "@maple/domain/policy"
import {
	RepoScanFindingsResponse,
	RepoScanFindingView,
	RepoScanRepositoriesResponse,
	VcsRepositoryId,
} from "@maple/domain/http"
import {
	RepoScanFindingId,
	RepoScanFindingKind,
	RepoScanFindingTriageStatus,
	RepoScanId,
} from "@maple/domain/repo-scan"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import * as Select from "@maple/views/ui/select"

// `/security/secrets` and `/security/iac`: one page per finding kind, the connected repositories'
// latest scans and what they found. Every finding of the kind is read once; filters run on the client.

export const StatusFilter = Schema.Literals(["open", "dismissed", "accepted_risk", "fixed", "all"])
export type StatusFilter = typeof StatusFilter.Type

/** A scan someone asked for: polled until the repository's latest scan is a newer, finished one. */
export const PendingScan = Schema.Struct({
	repositoryId: VcsRepositoryId,
	requestedAtMs: Schema.Finite,
	previousScanId: Schema.NullOr(RepoScanId),
})
export type PendingScan = typeof PendingScan.Type

export const Model = Schema.Struct({
	kind: RepoScanFindingKind,
	/** The org is in the `securityPosture` rollout; without it nothing is read. */
	isEnabled: Schema.Boolean,
	nowMs: Schema.Finite,
	grants: Schema.Array(Policy.PermissionName),
	repositories: KeyedSchema(RepoScanRepositoriesResponse, LoadFailure),
	findings: KeyedSchema(RepoScanFindingsResponse, LoadFailure),
	statusSelect: Select.Model,
	/** "all", or a repository id. */
	repositorySelect: Select.Model,
	shownRows: Schema.Finite,
	requestingScans: Schema.Array(VcsRepositoryId),
	pendingScans: Schema.Array(PendingScan),
	selectedId: Schema.NullOr(RepoScanFindingId),
	sheet: Dialog.Model,
	reason: Field.Model,
	isReasonSubmitted: Schema.Boolean,
	savingStatus: Schema.NullOr(RepoScanFindingTriageStatus),
})
export type Model = typeof Model.Type

/** The viewer may triage and request scans (`security:manage`). */
export const canManage = (model: Pick<Model, "grants">): boolean =>
	Policy.can(model.grants, "security:manage")

const result = <S extends Schema.Top>(schema: S) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

export const Message = defineMessageUnion({
	ReadClock: { nowMs: Schema.Finite },
	CompletedReadGrants: { grants: Schema.Array(Policy.PermissionName) },
	CompletedFetchRepositories: result(RepoScanRepositoriesResponse),
	CompletedFetchFindings: result(RepoScanFindingsResponse),
	ClickedRetry: {},
	ClickedScanNow: { repositoryId: VcsRepositoryId },
	CompletedScanRequest: {
		repositoryId: VcsRepositoryId,
		result: Schema.Result(Schema.Struct({ queued: Schema.Boolean }), LoadFailure),
	},
	TickedScanPoll: { nowMs: Schema.Finite },
	GotStatusSelectMessage: { message: Select.Message },
	GotRepositorySelectMessage: { message: Select.Message },
	ClickedShowMoreRows: {},
	ClickedFinding: { findingId: RepoScanFindingId },
	/** A link inside a row: it opens GitHub or the check's page, not the row's sheet. */
	ClickedExternalLink: {},
	GotSheetMessage: { message: Dialog.Message },
	GotReasonMessage: { message: Field.Message },
	ClickedTriage: { status: RepoScanFindingTriageStatus },
	CompletedTriage: { result: Schema.Result(RepoScanFindingView, LoadFailure) },
})
export type Message = typeof Message.Type
