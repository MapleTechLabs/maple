// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** GitHub's card on fixture data, for its parity and behaviour tests and the lab. */
import { VcsRepositoryId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, Layer, Schema, Option } from "effect"
import { ShowToast } from "../../../app-requests"
import { GithubStatus } from "../../../queries/integrations"
import { FAILURE } from "../detail/piece-states"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { GithubCardDef, githubCardImpl } from "./github"
import {
	DeleteGithubRepository,
	type GithubCardModel,
	initGithubCard,
	SetGithubAuditCategory,
	SetGithubAuditLog,
	SetGithubCiTraces,
	SetGithubPrReviewMany,
	SetGithubTrackedBranch,
	TrackReviewReposToggled,
} from "./github-model"
import { EMPTY_SELECTION, GITHUB_STATUSES, type GithubCase, REPO_OLD, SELECTION } from "./github-states"

const repoIdOf = Schema.decodeSync(VcsRepositoryId)

export const githubProps = (c: GithubCase): ProviderCardProps => ({
	integration: "github",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: c.isStarting === true,
	isAttemptOut: false,
	disconnect: { open: c.dialog !== undefined, isPending: c.dialog === "pending" },
	connectedVersion: 0,
	...(c.choose === true && { flow: { stage: "choose", hasAddedTarget: false } }),
	...(c.selection !== undefined && {
		picker: {
			selection: c.selection === "full" ? SELECTION : EMPTY_SELECTION,
			selecting: c.selecting ?? null,
		},
	}),
})

/** The status answering as `case` has it (never, while loading); writes never answer. */
export const githubLayer = (c: GithubCase) =>
	Layer.mergeAll(
		GithubStatus.toLayer(() =>
			c.status === undefined
				? Effect.never
				: c.status === "failed"
					? Effect.fail(FAILURE)
					: Effect.succeed(GITHUB_STATUSES[c.status]),
		),
		SetGithubCiTraces.toLayer(() => Effect.never),
		SetGithubAuditLog.toLayer(() => Effect.never),
		SetGithubAuditCategory.toLayer(() => Effect.never),
		SetGithubTrackedBranch.toLayer(() => Effect.never),
		DeleteGithubRepository.toLayer(() => Effect.never),
		SetGithubPrReviewMany.toLayer(() => Effect.never),
		TrackReviewReposToggled.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The card as `case` left it: a switch saving, a dialog or the branch popover open. */
export const githubModelOf = (c: GithubCase): GithubCardModel => {
	const base = initGithubCard()
	const status = c.status === undefined || c.status === "failed" ? null : GITHUB_STATUSES[c.status]
	const change = c.branchChange
	return {
		...base,
		isRefreshing: c.isRefreshing === true,
		isSavingReview: c.isSavingReview === true,
		refreshVersion: c.isRefreshing === true ? 1 : 0,
		...(c.saving === "ciTraces" && {
			ciTraces: !(status?.ciTracesEnabled ?? true),
			ciTracesServer: status?.ciTracesEnabled ?? true,
			isSavingCiTraces: true,
		}),
		...(c.saving === "auditLog" && {
			auditLog: !(status?.auditLogEnabled ?? true),
			auditLogServer: status?.auditLogEnabled ?? true,
			isSavingAuditLog: true,
		}),
		...(c.saving === "securityAlerts" && {
			auditCategories: [{ id: "securityAlerts", enabled: true, isSaving: true }],
		}),
		...Option.match(Option.fromUndefinedOr(c.repoDelete), {
			onNone: () => undefined,
			onSome: (repoDelete) => ({
				repoToDelete: repoIdOf(REPO_OLD),
				isDeleteOpen: true,
				deletingRepo: repoDelete === "pending" ? repoIdOf(REPO_OLD) : null,
			}),
		}),
		...Option.match(Option.fromUndefinedOr(c.branchOpen), {
			onNone: () => undefined,
			onSome: (branchOpen) => ({
				branchRepo: repoIdOf(branchOpen.repoId),
				branchQuery: branchOpen.query ?? "",
			}),
		}),
		...Option.match(Option.fromUndefinedOr(change), {
			onNone: () => undefined,
			onSome: (change) => ({
				pendingBranch: { repoId: repoIdOf(change.repoId), branch: change.branch },
				isBranchDialogOpen: true,
				savingBranches: change.isSaving
					? [{ repoId: repoIdOf(change.repoId), branch: change.branch }]
					: [],
			}),
		}),
	}
}

export const seededGithubCard = (c: GithubCase) =>
	GithubCardDef.make({ ...githubCardImpl, init: ($) => $.set(githubModelOf(c)) })
