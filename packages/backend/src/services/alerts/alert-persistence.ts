import * as Orm from "@maple-dev/effect-orm/database"
import type { MapleDb } from "@maple/db/client"
import { AlertPersistenceError, AlertValidationError, type OrgId } from "@maple/domain/http"
import { makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"

/** Shared `unknown -> AlertPersistenceError` mapper for every alerts service. */
export const makePersistenceError = makePersistenceErrorMapper(
	AlertPersistenceError,
	"Alert persistence failed",
)

/** Shared single-detail `AlertValidationError` constructor for alerts services. */
export const validationError = (message: string) => new AlertValidationError({ message, details: [message] })

/**
 * The per-org lock every alert rule write takes inside its transaction, so a name check or a
 * destination check and the write that follows are atomic.
 */
export const lockOrgAlertRules = (db: MapleDb, orgId: OrgId) =>
	db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}))`)

/** The per-org lock a maintenance window create takes, so the org cap count and the insert are atomic. */
export const lockOrgMaintenanceWindows = (db: MapleDb, orgId: OrgId) =>
	db.execute(
		Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext('alert_maintenance_windows'))`,
	)
