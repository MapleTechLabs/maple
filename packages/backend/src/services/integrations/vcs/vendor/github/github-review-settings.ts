import {
	IntegrationsValidationError,
	type OrgId,
	PrReviewOrgSettings,
	PrReviewRepositoryConfig,
	type UserId,
	type VcsRepositoryId,
} from "@maple/domain/http"
import { Context, Effect, Option, Array as Arr, String as Str } from "effect"
import type { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { asPersistence } from "./github-connection"

/** Trims and de-duplicates a review config, dropping empty fields so a later default reaches it. */
const cleanPrReviewConfig = Effect.fn("GithubConnectService.cleanPrReviewConfig")(function* (
	config: PrReviewRepositoryConfig,
) {
	const { instructions: rawInstructions, ignorePaths: rawPaths, ...reviewOptions } = config
	const ignorePaths = [...new Set(Arr.filter(Arr.map(rawPaths ?? [], Str.trim), (path) => path !== ""))]
	if (ignorePaths.length > 50)
		return yield* new IntegrationsValidationError({ message: "At most 50 ignored paths." })
	const instructions = Str.trim(rawInstructions ?? "")
	return new PrReviewRepositoryConfig({
		...reviewOptions,
		...(instructions ? { instructions } : undefined),
		...(ignorePaths.length > 0 ? { ignorePaths } : undefined),
	})
})

export const makeReviewSettings = (repo: Context.Service.Shape<typeof VcsRepository>) => {
	const setPrReviewEnabled = Effect.fn("GithubConnectService.setPrReviewEnabled")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		enabled: boolean,
	) {
		const existing = yield* asPersistence(repo.getRepositoryById(orgId, repositoryId))
		if (Option.isNone(existing)) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_pr_review.outcome": "repository_not_found",
			})
			return yield* new IntegrationsValidationError({ message: "Repository not found" })
		}
		if (enabled && existing.value.status !== "active") {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_pr_review.outcome": "repository_removed",
			})
			return yield* new IntegrationsValidationError({
				message:
					"This repository is no longer accessible to the GitHub installation. Grant access on GitHub before enabling reviews.",
			})
		}
		yield* asPersistence(repo.setPrReviewEnabled(orgId, repositoryId, enabled))
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.repository.id": repositoryId,
			"vcs.set_pr_review.outcome": "changed",
			"vcs.pr_review.enabled": enabled,
		})
		return { enabled }
	})

	const setPrReviewEnabledMany = Effect.fn("GithubConnectService.setPrReviewEnabledMany")(function* (
		orgId: OrgId,
		repositoryIds: Arr.NonEmptyReadonlyArray<VcsRepositoryId>,
		enabled: boolean,
	) {
		const existing = yield* asPersistence(repo.getRepositoriesByIds(orgId, repositoryIds))
		const changing = Arr.map(
			Arr.filter(existing, (r) => (!enabled || r.status === "active") && r.prReviewEnabled !== enabled),
			(r) => r.id,
		)
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.pr_review.enabled": enabled,
			"vcs.set_pr_review.requested": repositoryIds.length,
			"vcs.set_pr_review.changed": changing.length,
		})
		if (Arr.isReadonlyArrayNonEmpty(changing)) {
			yield* asPersistence(repo.setPrReviewEnabledMany(orgId, changing, enabled))
		}
		return { repositoryIds: changing }
	})

	const requireRepository = (orgId: OrgId, repositoryId: VcsRepositoryId) =>
		asPersistence(repo.getRepositoryById(orgId, repositoryId)).pipe(
			Effect.flatMap((existing) =>
				Effect.fromOption(
					existing,
					() => new IntegrationsValidationError({ message: "Repository not found" }),
				),
			),
		)

	const getPrReviewConfig = Effect.fn("GithubConnectService.getPrReviewConfig")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) {
		yield* requireRepository(orgId, repositoryId)
		return yield* asPersistence(repo.getPrReviewConfig(orgId, repositoryId))
	})

	const getPrReviewConfigs = (orgId: OrgId, repositoryIds: ReadonlyArray<VcsRepositoryId>) =>
		asPersistence(repo.getPrReviewConfigs(orgId, repositoryIds))

	// Trimmed and de-duplicated on the way in, so the kickoff and the enforcement read the same list.
	const setPrReviewConfig = Effect.fn("GithubConnectService.setPrReviewConfig")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		config: PrReviewRepositoryConfig,
	) {
		const repository = yield* requireRepository(orgId, repositoryId)
		// A public repository's review is world-readable, so its agent never reads telemetry. A
		// value saved while it was private stays (reviews ignore it), so its other rules still save.
		if (
			!repository.isPrivate &&
			config.mapleToolAccess === true &&
			(yield* asPersistence(repo.getPrReviewConfig(orgId, repositoryId))).mapleToolAccess !== true
		) {
			return yield* new IntegrationsValidationError({
				message: "Maple tools cannot be turned on for a public repository.",
			})
		}
		const cleaned = yield* cleanPrReviewConfig(config)
		const ignorePaths = cleaned.ignorePaths ?? []
		const instructions = cleaned.instructions
		yield* asPersistence(repo.setPrReviewConfig(orgId, repositoryId, cleaned))
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.repository.id": repositoryId,
			"vcs.pr_review.ignore_paths": ignorePaths.length,
			"vcs.pr_review.has_instructions": instructions !== undefined && instructions !== "",
		})
		return cleaned
	})

	const getPrReviewSettings = Effect.fn("GithubConnectService.getPrReviewSettings")(function* (
		orgId: OrgId,
	) {
		return yield* asPersistence(repo.getPrReviewSettings(orgId))
	})

	const anyReviewedRepositoryAutoApproves = Effect.fn(
		"GithubConnectService.anyReviewedRepositoryAutoApproves",
	)(function* (orgId: OrgId) {
		return yield* asPersistence(repo.anyReviewedRepositoryAutoApproves(orgId))
	})

	const setPrReviewSettings = Effect.fn("GithubConnectService.setPrReviewSettings")(function* (
		orgId: OrgId,
		settings: PrReviewOrgSettings,
		updatedBy: UserId,
	) {
		const defaults =
			settings.defaults === undefined ? undefined : yield* cleanPrReviewConfig(settings.defaults)
		const cleaned = new PrReviewOrgSettings({
			...Option.match(Option.fromUndefinedOr(settings.model), {
				onNone: () => undefined,
				onSome: (model) => ({ model }),
			}),
			// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.keys would need a cast
			...(defaults === undefined || Object.keys(defaults).length === 0 ? undefined : { defaults }),
		})
		yield* asPersistence(repo.setPrReviewSettings(orgId, cleaned, updatedBy))
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.pr_review.model": cleaned.model ?? "default",
			"vcs.pr_review.has_defaults": cleaned.defaults !== undefined,
		})
		return cleaned
	})

	return {
		setPrReviewEnabled,
		setPrReviewEnabledMany,
		getPrReviewConfig,
		getPrReviewConfigs,
		getPrReviewSettings,
		anyReviewedRepositoryAutoApproves,
		setPrReviewSettings,
		setPrReviewConfig,
	}
}
