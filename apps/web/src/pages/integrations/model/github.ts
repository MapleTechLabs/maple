import { GithubInstallationSelection, VcsRepositoryId } from "@maple/domain/http"
import { GithubAuditCategoryId } from "@maple/domain/github-audit"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import * as Dialog from "@maple/views/kit/dialog.helpers"
import * as Popover from "@maple/views/kit/popover.helpers"

/** The hub's status read for GitHub. */
export const GITHUB_STATUS_READ = {
	name: "LoadIntegrationsGithubStatus",
	read: (_refresh: boolean) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.integrations.githubStatus()),
}

export const GithubCardModel = Schema.Struct({
	selection: Schema.NullOr(GithubInstallationSelection),
	selectingInstallation: Schema.NullOr(Schema.String),
	/** The Refresh button's 700 ms spinner (`refreshing`), versioned so a late timer is ignored. */
	isRefreshing: Schema.Boolean,
	refreshVersion: Schema.Number,
	/** The CI traces switch: the optimistic value (null = the server's) and the write in flight. */
	ciTraces: Schema.NullOr(Schema.Boolean),
	/** The server value the optimistic one was set against; a new server value wins. */
	ciTracesServer: Schema.NullOr(Schema.Boolean),
	isSavingCiTraces: Schema.Boolean,
	/** The audit log switch, the same way. */
	auditLog: Schema.NullOr(Schema.Boolean),
	auditLogServer: Schema.NullOr(Schema.Boolean),
	isSavingAuditLog: Schema.Boolean,
	/**
	 * The audit categories switched here, until a status read with no save in flight replaces them:
	 * each one's optimistic value and whether its write is in flight.
	 */
	auditCategories: Schema.Array(
		Schema.Struct({ id: GithubAuditCategoryId, enabled: Schema.Boolean, isSaving: Schema.Boolean }),
	),
	/** Re-read every 3 s for 10 s after a branch change queues a backfill. */
	isForcePolling: Schema.Boolean,
	forcePollVersion: Schema.Number,
	/** Removed repository awaiting the delete confirmation, and the one being deleted. */
	repoToDelete: Schema.NullOr(VcsRepositoryId),
	deletingRepo: Schema.NullOr(VcsRepositoryId),
	deleteDialog: Dialog.Model,
	/** The branch selector: one popover open at a time; its repo, search and the pending change. */
	branchRepo: Schema.NullOr(VcsRepositoryId),
	branchPopover: Popover.Model,
	branchQuery: Schema.String,
	pendingBranch: Schema.NullOr(Schema.Struct({ repoId: VcsRepositoryId, branch: Schema.String })),
	branchDialog: Dialog.Model,
	/** The optimistic tracked branches whose saves are in flight, one per repository. */
	savingBranches: Schema.Array(Schema.Struct({ repoId: VcsRepositoryId, branch: Schema.String })),
})

export type GithubCardModel = typeof GithubCardModel.Type
