import { PostMergeWake, PostMergeWorkflow } from "@maple/backend/services/pr-review/post-merge-workflow"
import type { PrReviewPostMergeServiceApi } from "@maple/backend/services/pr-review/PrReviewPostMergeService"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import { Cause, Config, Effect, Option, Schema } from "effect"

type Rollout = {
	readonly orgId: PostMergeWake["orgId"] | undefined
	readonly mode: PostMergeWake["mode"]
}

// Only the stage-derived production environment defaults to active across all organizations.
export const rolloutFor = (env: Record<string, unknown>) =>
	Config.all({
		environment: Config.option(Config.String("MAPLE_ENVIRONMENT")),
		orgId: Config.option(Config.schema(PostMergeWake.fields.orgId, "MAPLE_POST_MERGE_CLUSTER_ORG")),
		mode: Config.option(
			Config.schema(Schema.Literals(["active", "shadow", "off"]), "MAPLE_POST_MERGE_CLUSTER_MODE"),
		),
	}).pipe(
		Effect.map(({ environment, orgId, mode }): Option.Option<Rollout> => {
			const production = Option.contains(environment, "production")
			const selected = Option.getOrUndefined(mode) ?? (production ? "active" : "off")
			if (selected === "off" || (!production && Option.isNone(orgId))) return Option.none()
			return Option.some({ orgId: Option.getOrUndefined(orgId), mode: selected })
		}),
		Effect.orElseSucceed(() => Option.none<Rollout>()),
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Worker config boundary
		Effect.provide(workerEnvLayer(env)),
	)

export const matchesRollout = (rollout: Option.Option<Rollout>, wake: PostMergeWake) =>
	Option.isSome(rollout) &&
	rollout.value.mode === wake.mode &&
	(rollout.value.orgId === undefined || rollout.value.orgId === wake.orgId)

/** Run after the normal tick, inside its deadline. Failure leaves the cron fully authoritative. */
export const seedPostMerge = (rollout: Rollout, service: Pick<PrReviewPostMergeServiceApi, "upcoming">) =>
	service.upcoming(rollout.orgId).pipe(
		Effect.flatMap((rows) =>
			Effect.forEach(
				rows,
				(row) =>
					PostMergeWorkflow.execute({ ...row, mode: rollout.mode }, { discard: true }).pipe(
						Effect.timeout("5 seconds"),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logWarning("[PrReviewPostMerge] workflow start failed").pipe(
										Effect.annotateLogs({ reviewId: row.reviewId, mode: rollout.mode }),
									),
						),
					),
				{ concurrency: 2, discard: true },
			),
		),
		Effect.catchTag("@maple/backend/lib/DatabaseError", () =>
			Effect.logWarning("[PrReviewPostMerge] could not read upcoming reviews"),
		),
	)
