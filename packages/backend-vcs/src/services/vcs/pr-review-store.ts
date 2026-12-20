import {
	currentModelId,
	mergePrReviewConfig,
	type OrgId,
	PrReviewModel,
	PrReviewOrgSettings,
	PrReviewRepositoryConfig,
	type UserId,
	VcsRepositoryId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewSettings, VcsRepositoryPrActivity, VcsRepositories } from "@maple/db/tables"
import { Array as Arr, Clock, Effect, Number as N, Option, Schema } from "effect"
import { type VcsPersistence } from "./vcs-persistence"

const DAY_MS = 86_400_000

/** The start of the UTC day holding `ms`, for a non-negative epoch time. */
const startOfUtcDay = (ms: number): number => N.subtract(ms, N.remainder(ms, DAY_MS))

const decodePrReviewConfig = Schema.decodeUnknownOption(PrReviewRepositoryConfig)
const decodePrReviewModel = Schema.decodeUnknownOption(PrReviewModel)

export const makePrReviewStore = ({ dbExecute, dbRead }: VcsPersistence) => {
	// The pull request review opt-in. Org-scoped like every other write here so
	// a repository id from another tenant no-ops.
	const setPrReviewEnabled = Effect.fn("VcsRepository.setPrReviewEnabled")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		enabled: boolean,
	) {
		const now = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.run(
				PG.update(VcsRepositories)
					.set({ prReviewEnabled: enabled, updatedAt: now })
					.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)]),
			),
		)
	})

	// The opt-in for several repositories at once; the ids not in the org change nothing.
	const setPrReviewEnabledMany = Effect.fn("VcsRepository.setPrReviewEnabledMany")(function* (
		orgId: OrgId,
		repositoryIds: Arr.NonEmptyReadonlyArray<VcsRepositoryId>,
		enabled: boolean,
	) {
		const now = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.run(
				PG.update(VcsRepositories)
					.set({ prReviewEnabled: enabled, updatedAt: now })
					.where(($) => [$.orgId.eq(orgId), $.id.in_(...new Set(repositoryIds))]),
			),
		)
	})

	// Counts one pull request opened on the repository, on the UTC day of `atMs`.
	// Gated on the share-locked repo row so a stale worker cannot recreate activity for a purged repo.
	const recordPullRequestOpened = Effect.fn("VcsRepository.recordPullRequestOpened")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		atMs: number,
	) {
		const day = startOfUtcDay(atMs)
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const parent = yield* db.run(
						PG.from(VcsRepositories)
							.select("id")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
							.forShare(),
					)
					if (parent.length === 0) return
					yield* db.run(
						PG.insertInto(VcsRepositoryPrActivity)
							.values({ orgId, repositoryId, day, opened: 1 })
							.onConflictDoUpdate({
								target: ["repositoryId", "day"],
								set: ($) => ({ opened: $.opened.add(1) }),
							}),
					)
				}),
			),
		)
	})

	// Pull requests opened per repository on the UTC days from `sinceMs`'s day on.
	const pullRequestsOpenedByRepository = Effect.fn("VcsRepository.pullRequestsOpenedByRepository")(
		function* (orgId: OrgId, sinceMs: number) {
			const rows = yield* dbRead("vcs_repository_pr_activity")((db) =>
				db.run(
					PG.from(VcsRepositoryPrActivity)
						.select(($) => ({ repositoryId: $.repositoryId, opened: PG.sum($.opened) }))
						.where(($) => [$.orgId.eq(orgId), $.day.gte(startOfUtcDay(sinceMs))])
						.groupBy("repositoryId"),
				),
			)
			return new Map(Arr.map(rows, (row) => [row.repositoryId, row.opened ?? 0] as const))
		},
	)

	// A repository's review settings. A stored value that no longer decodes (a field renamed
	// since) reads as the defaults rather than failing every review of the repository.
	const getPrReviewConfig = Effect.fn("VcsRepository.getPrReviewConfig")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(VcsRepositories)
					// Read raw, so a stale value reaches the lenient decode below instead of failing the row.
					.select(($) => ({ config: PG.undecoded($.prReviewConfig) }))
					.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
					.limit(1),
			),
		)
		return Option.getOrElse(
			decodePrReviewConfig(rows[0]?.config ?? {}),
			() => new PrReviewRepositoryConfig({}),
		)
	})

	// Several repositories' review settings in one read; ids outside the org are absent.
	const getPrReviewConfigs = Effect.fn("VcsRepository.getPrReviewConfigs")(function* (
		orgId: OrgId,
		repositoryIds: ReadonlyArray<VcsRepositoryId>,
	) {
		if (repositoryIds.length === 0) return new Map<VcsRepositoryId, PrReviewRepositoryConfig>()
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(VcsRepositories)
					.select(($) => ({ id: $.id, config: PG.undecoded($.prReviewConfig) }))
					.where(($) => [$.orgId.eq(orgId), $.id.in_(...new Set(repositoryIds))]),
			),
		)
		return new Map(
			Arr.map(
				rows,
				(row) =>
					[
						row.id,
						Option.getOrElse(
							decodePrReviewConfig(row.config ?? {}),
							() => new PrReviewRepositoryConfig({}),
						),
					] as const,
			),
		)
	})

	const setPrReviewConfig = Effect.fn("VcsRepository.setPrReviewConfig")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		config: PrReviewRepositoryConfig,
	) {
		const now = yield* Clock.currentTimeMillis
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.update(VcsRepositories)
					.set({ prReviewConfig: config, updatedAt: now })
					.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
					.returning("id"),
			),
		)
		return rows.length > 0
	})

	const getPrReviewSettings = Effect.fn("VcsRepository.getPrReviewSettings")(function* (orgId: OrgId) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(PrReviewSettings)
					.select(($) => ({ model: $.model, defaults: PG.undecoded($.defaults) }))
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		)
		// Each field decodes on its own: a model dropped from the catalog keeps the defaults.
		const saved = rows[0]?.model
		const model = decodePrReviewModel(typeof saved === "string" ? currentModelId(saved) : saved)
		const defaults = decodePrReviewConfig(rows[0]?.defaults ?? {})
		return new PrReviewOrgSettings({
			...(Option.isSome(model) ? { model: model.value } : undefined),
			...(Option.isSome(defaults) ? { defaults: defaults.value } : undefined),
		})
	})

	// Whether a repository that is reviewed turns automatic approval on in its own settings.
	const anyReviewedRepositoryAutoApproves = Effect.fn("VcsRepository.anyReviewedRepositoryAutoApproves")(
		function* (orgId: OrgId) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(VcsRepositories)
						.select(($) => ({ config: PG.undecoded($.prReviewConfig) }))
						.where(($) => [$.orgId.eq(orgId), $.prReviewEnabled.eq(true)]),
				),
			)
			return Arr.some(rows, (row) =>
				Option.exists(
					decodePrReviewConfig(row.config ?? {}),
					(config) => config.autoApprove === true,
				),
			)
		},
	)

	// What a review of the repository runs with: its own settings over the organization's.
	const getEffectivePrReviewConfig = Effect.fn("VcsRepository.getEffectivePrReviewConfig")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) {
		const [settings, config] = yield* Effect.all(
			[getPrReviewSettings(orgId), getPrReviewConfig(orgId, repositoryId)],
			{ concurrency: 2 },
		)
		return mergePrReviewConfig(settings.defaults, config)
	})

	const setPrReviewSettings = Effect.fn("VcsRepository.setPrReviewSettings")(function* (
		orgId: OrgId,
		settings: PrReviewOrgSettings,
		updatedBy: UserId,
	) {
		const now = yield* Clock.currentTimeMillis
		const values = {
			model: settings.model ?? null,
			defaults: settings.defaults ?? null,
			updatedAt: now,
			updatedBy,
		}
		yield* dbExecute((db) =>
			db.run(
				PG.insertInto(PrReviewSettings)
					.values({ orgId, ...values })
					.onConflictDoUpdate({ target: ["orgId"], set: values }),
			),
		)
	})

	return {
		setPrReviewEnabled,
		setPrReviewEnabledMany,
		recordPullRequestOpened,
		pullRequestsOpenedByRepository,
		getPrReviewConfig,
		getPrReviewConfigs,
		setPrReviewConfig,
		getEffectivePrReviewConfig,
		anyReviewedRepositoryAutoApproves,
		getPrReviewSettings,
		setPrReviewSettings,
	}
}
