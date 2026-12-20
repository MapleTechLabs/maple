import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, type AlertDestinationRow } from "@maple/db/tables"
import {
	AlertDestinationDocument,
	AlertDestinationId,
	AlertDestinationStoredConfigInvalidError,
	AlertDestinationType as AlertDestinationTypeSchema,
	AlertDestinationsListResponse,
	AlertRuleStoredConfigInvalidError,
	type AlertRuleId,
	type OrgId,
} from "@maple/domain/http"
import { DateTime, Effect, Option, Schema, String as Str } from "effect"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { makePersistenceError } from "./alert-persistence"
import { DestinationPublicConfigSchema, type DestinationPublicConfig } from "./AlertDestinationHydration"

const DestinationIdArraySchema = Schema.Array(AlertDestinationId)

export const normalizeOptionalString = (value: string | null | undefined) => {
	const trimmed = value == null ? undefined : Str.trim(value)
	return trimmed && trimmed.length > 0 ? trimmed : null
}

export const decodeStoredAlertRuleDestinationIds = (
	ruleId: AlertRuleId,
	value: unknown,
): Effect.Effect<ReadonlyArray<AlertDestinationId>, AlertRuleStoredConfigInvalidError> =>
	Schema.decodeUnknownEffect(DestinationIdArraySchema)(value).pipe(
		Effect.mapError(
			(cause) =>
				new AlertRuleStoredConfigInvalidError({
					message: "Stored rule destinations are invalid",
					ruleId,
					component: "destination_ids",
					cause,
				}),
		),
	)

export const decodeAlertDestinationIdSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.id)
const decodeAlertDestinationTypeSync = Schema.decodeUnknownSync(AlertDestinationTypeSchema)

const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.createdAt)
const isoFromMs = (ms: number) => decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

const decodePublicConfig = (
	row: AlertDestinationRow,
): Effect.Effect<DestinationPublicConfig, AlertDestinationStoredConfigInvalidError> =>
	Schema.decodeUnknownEffect(DestinationPublicConfigSchema)(row.configJson).pipe(
		Effect.mapError(
			(cause) =>
				new AlertDestinationStoredConfigInvalidError({
					message: "Stored destination config is invalid",
					destinationId: row.id,
					component: "public_config",
					cause,
				}),
		),
	)

export const destinationDocumentFromRow = (
	row: AlertDestinationRow,
	publicConfig: DestinationPublicConfig,
): AlertDestinationDocument =>
	new AlertDestinationDocument({
		id: decodeAlertDestinationIdSync(row.id),
		name: row.name,
		type: decodeAlertDestinationTypeSync(row.type),
		enabled: row.enabled,
		summary: publicConfig.summary,
		channelLabel: publicConfig.channelLabel,
		memberUserIds: publicConfig.memberUserIds != null ? [...publicConfig.memberUserIds] : null,
		...Option.match(Option.fromUndefinedOr(publicConfig.chatConnector), {
			onNone: () => undefined,
			onSome: (chatConnector) => ({ chatConnector }),
		}),
		...Option.match(Option.fromUndefinedOr(publicConfig.chatWorkspaceId), {
			onNone: () => undefined,
			onSome: (chatWorkspaceId) => ({ chatWorkspaceId }),
		}),
		...Option.match(Option.fromUndefinedOr(publicConfig.linearTeamId), {
			onNone: () => undefined,
			onSome: (linearTeamId) => ({ linearTeamId }),
		}),
		lastTestedAt: row.lastTestedAt == null ? null : isoFromMs(row.lastTestedAt),
		lastTestError: row.lastTestError,
		consecutiveFailures: row.consecutiveFailures,
		lastFailureAt: row.lastFailureAt == null ? null : isoFromMs(row.lastFailureAt),
		disabledAt: row.disabledAt == null ? null : isoFromMs(row.disabledAt),
		disabledReason: row.disabledReason,
		createdAt: isoFromMs(row.createdAt),
		updatedAt: isoFromMs(row.updatedAt),
	})

export const rowToDestinationDocument = (
	row: AlertDestinationRow,
	publicConfig: DestinationPublicConfig,
): Effect.Effect<AlertDestinationDocument, AlertDestinationStoredConfigInvalidError> =>
	Effect.try({
		try: () => destinationDocumentFromRow(row, publicConfig),
		catch: (cause) =>
			new AlertDestinationStoredConfigInvalidError({
				message: "Stored destination document is invalid",
				destinationId: row.id,
				component: "document",
				cause,
			}),
	})

export const makeDestinationList = (database: DatabaseApi) => {
	const dbExecute = makeDbExecute(database, "AlertDestinationsService", makePersistenceError)
	return Effect.fn("AlertDestinationsService.listDestinations")(function* (orgId: OrgId) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertDestinations)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.orderBy(["createdAt", "desc"], ["id", "desc"]),
			),
		)
		const destinations = yield* Effect.forEach(rows, (row) =>
			Effect.flatMap(decodePublicConfig(row), (config) => rowToDestinationDocument(row, config)),
		)
		return new AlertDestinationsListResponse({ destinations })
	})
}
