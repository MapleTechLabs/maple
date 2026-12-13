import { UserId as UserIdSchema } from "@maple/domain/http"
import { Schema, Number as Num } from "effect"

const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
export const SYSTEM_USER_ID = decodeUserIdSync("system-errors")
export const TICK_MINUTE_MS = 60_000

/** Bound one warehouse query without dropping backlog: a lagging cursor advances
 * by at most this much per cron and continues catching up on later invocations.
 * Five minutes recovers a one-hour outage in ~12 crons while keeping the widest
 * possible apply at ~5x steady state, so a backlog can never grow a window the
 * transaction cannot commit inside its lease. */
export const TICK_MAX_WINDOW_MS = Num.multiply(5, TICK_MINUTE_MS)

/** Active-org discovery window — a superset of the bootstrap scan window so an org
 *  with recent errors still gets scanned, with slack for
 *  cron jitter and MV write lag. */
export const ERROR_ACTIVE_DISCOVERY_WINDOW_MS = Num.multiply(15, 60_000)
