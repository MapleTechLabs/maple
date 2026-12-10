import { type RailwayIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Effect, Schema, Array as Arr } from "effect"
import { IntegrationStatuses } from "../../../../../data/integration-statuses"
import * as Field from "@maple/views/kit/field.helpers"

export const RailwayCardModel = Schema.Struct({
	/** The token form's state (the shape the infra page's form shares). */
	connect: Schema.Struct({
		token: Field.Model,
		isSubmitting: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	isRotating: Schema.Boolean,
	isSyncing: Schema.Boolean,
})

export type RailwayCardModel = typeof RailwayCardModel.Type

/** The hub's status read for Railway, shared with the sidebar. */
export const RAILWAY_STATUS_READ = {
	name: "LoadIntegrationsRailwayStatus",
	read: (refresh: boolean) =>
		Effect.flatMap(IntegrationStatuses, (statuses) => statuses.railway({ refresh })),
}

/** Environments the poller has not completed a first sync for yet (and has not failed on). */
export const unsyncedEnvironments = (status: RailwayIntegrationStatus): number =>
	Arr.filter(
		status.environments,
		(environment) => environment.lastSyncedAt === null && environment.lastError === null,
	).length

export const connectedToastOf = (status: RailwayIntegrationStatus, mode: "connect" | "rotate") => {
	const synced = Arr.filter(status.environments, (environment) => environment.lastSyncedAt !== null).length
	const failed = Arr.filter(
		status.environments,
		(environment) => environment.lastSyncedAt === null && environment.lastError !== null,
	).length
	const queued = unsyncedEnvironments(status)
	return {
		title: mode === "rotate" ? "Railway token updated" : "Railway connected",
		description:
			status.environments.length === 0
				? "This token can't see any projects yet."
				: failed > 0
					? `${countLabel(synced, "environment")} synced, ${failed} failed. The rows below say why.`
					: queued === 0
						? `Pulled the last hour of metrics for ${countLabel(synced, "environment")}.`
						: `${countLabel(synced, "environment")} synced, ${queued} more within 5 minutes.`,
	}
}
