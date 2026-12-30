import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import {
	Array as Arr,
	Cause,
	Clock,
	Duration,
	Effect,
	Option,
	Predicate,
	Redacted,
	Schema,
	Number as Num,
} from "effect"
import { formatWarehouseDateTime } from "@maple/query-engine/datetime"
import { OrgId, UserId } from "@maple/domain/http"
import {
	SMART_ALERTS_SHADOW_WARMUP_MINUTES,
	SmartAlertsEvidence,
	SmartAlertsShadowDecisionKind,
} from "@maple/domain/smart-alerts-shadow"
import { Env } from "@maple/backend-platform/Env"
import { readBoundedText } from "@maple/backend-platform/http/bounded-body"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { isValidInternalBearer } from "@maple/backend-core/auth/internal-auth"
import { systemTenant } from "@maple/backend-core/auth/system-tenant"
import { PaidOrgs } from "@maple/backend-core/billing/PaidOrgs"
import { shadowDirectory } from "@maple/backend-core/org/shadow-directory"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { SmartAlertsNotifier } from "@maple/backend-alerting/SmartAlertsNotifier"
import {
	SmartAlertsShadowService,
	type SmartAlertsShadowReport,
} from "@maple/backend-alerting/SmartAlertsShadowService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { makeShadowRead, type ShadowInput } from "@maple/backend-core/warehouse/shadow-queries"
import { SMART_ALERTS_INTERNAL_PATH } from "../http/api-observability"

const integer = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
const orgField = Schema.String.check(Schema.isPattern(/^org_[A-Za-z0-9]{1,100}$/))
const MAX_REPORT_EVENTS = 100
const MAX_REPORT_TEXT = 200
// A JSON escape (`\u0001`, or any non-ASCII character from an ASCII-only encoder) is six bytes
// per code unit: a full report of them, evidence included, is about 410 KB, so every valid one fits.
const MAX_BODY_BYTES = 524288
/**
 * How long a stored report waits on its sends. The worker gives a request 45 seconds, and one
 * that answers later is sent again; a pass that ran this long is picked up by the next report.
 */
export const SHADOW_NOTIFY_TIMEOUT = Duration.seconds(38)
/** The oldest minute the worker may read or report on: eight days back. */
const MAX_AGE_SECONDS = 691200
const decode = Schema.decodeUnknownEffect(
	Schema.fromJsonString(
		Schema.Union([
			Schema.Struct({ kind: Schema.Literal("discover"), offset: integer }),
			Schema.Struct({
				kind: Schema.Literals(["traces", "context"]),
				org: orgField,
				start: integer,
				end: integer,
			}),
			Schema.Struct({
				kind: Schema.Literal("report"),
				org: orgField,
				through: integer,
				warmup: integer.check(Schema.isLessThanOrEqualTo(SMART_ALERTS_SHADOW_WARMUP_MINUTES)),
				version: Schema.String.check(Schema.isPattern(/^[0-9A-Za-z.-]{1,40}$/)),
				// [minute, decision, service, reason, evidence?]
				events: Schema.Array(
					Schema.Tuple([
						integer,
						SmartAlertsShadowDecisionKind,
						Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_REPORT_TEXT)),
						Schema.String.check(Schema.isMaxLength(MAX_REPORT_TEXT)),
						Schema.optionalKey(SmartAlertsEvidence),
					]),
				).check(Schema.isMaxLength(MAX_REPORT_EVENTS)),
			}),
		]),
	),
	{ onExcessProperty: "error" },
)
const actor = UserId.make("system-smart-alerts")
const empty = (status: number) => HttpServerResponse.empty({ status })
const headers = { "cache-control": "private, no-store" }

const label = (error: unknown, field: "_tag" | "kind" | "setting") =>
	Predicate.hasProperty(error, field) && Predicate.isString(error[field]) ? error[field] : undefined

/** Which error a read failed with and the limit it hit. Its message may quote SQL, so that stays out. */
const readFailure = (error: unknown) => {
	const limit = label(error, "kind") ?? label(error, "setting")
	return {
		error: label(error, "_tag") ?? "unknown",
		...Option.match(Option.fromUndefinedOr(limit), {
			onNone: () => undefined,
			onSome: (limit) => ({ limit }),
		}),
	}
}

export const shadowHandler =
	<E, R, E2, R2, E3, R3, E4, R4>(
		token: string | undefined,
		directory: ReturnType<typeof shadowDirectory>,
		run: (input: ShadowInput) => Effect.Effect<{ readonly rows: unknown }, E, R>,
		record: (
			orgId: OrgId,
			report: SmartAlertsShadowReport,
		) => Effect.Effect<{ readonly stored: number }, E2, R2>,
		notify: (
			orgId: OrgId,
		) => Effect.Effect<
			{ readonly sent: number; readonly failed: number; readonly expired: number },
			E3,
			R3
		>,
		notified: (orgIds: ReadonlyArray<OrgId>) => Effect.Effect<ReadonlyArray<OrgId>, E4, R4>,
	) =>
	(req: HttpServerRequest.HttpServerRequest) =>
		Effect.gen(function* () {
			if (!directory || !isValidInternalBearer(req.headers.authorization, token)) return empty(401)
			const decoded = yield* readBoundedText(req, MAX_BODY_BYTES).pipe(
				Effect.flatMap(decode),
				Effect.option,
			)
			if (Option.isNone(decoded)) return empty(400)
			const input = decoded.value
			if (input.kind === "discover") {
				const page = yield* directory.page(input.offset).pipe(Effect.mapError(() => "discovery"))
				// The worker reads every other org each few minutes, as nobody waits for a send there.
				// Without the list it reads all of them every minute, so a failure costs reads, not alerts.
				const reachable = yield* notified(Arr.map(page.orgs, (id) => OrgId.make(id))).pipe(
					Effect.tapError(() =>
						Effect.logWarning("Smart Alerts shadow request failed").pipe(
							Effect.annotateLogs({ stage: "notified" }),
						),
					),
					Effect.option,
				)
				return yield* HttpServerResponse.json(
					Option.match(reachable, {
						onNone: () => page,
						onSome: (orgs) => ({ ...page, notified: orgs }),
					}),
					{ headers },
				)
			}
			const millis = yield* Clock.currentTimeMillis
			const now = Math.floor(Num.divideUnsafe(millis, 1000))
			if (input.kind === "report") {
				const { org, through, warmup, version, events } = input
				const oldest = Num.subtract(through, MAX_AGE_SECONDS)
				if (
					Num.remainder(through, 60) !== 0 ||
					through > now ||
					through < Num.subtract(now, MAX_AGE_SECONDS) ||
					!Arr.every(
						events,
						([minute]) => Num.remainder(minute, 60) === 0 && minute < through && minute >= oldest,
					)
				)
					return empty(400)
				if (!(yield* directory.allowed(org).pipe(Effect.mapError(() => "authorization"))))
					return empty(403)
				const result = yield* record(OrgId.make(org), {
					through,
					warmupMinutes: warmup,
					version,
					events: Arr.map(events, ([minute, decision, service, reason, evidence]) => ({
						minute,
						decision,
						service,
						reason,
						evidence: evidence ?? null,
					})),
				}).pipe(Effect.mapError(() => "report"))
				// Every report sends what is still unsent, so one that fails here goes out a minute on.
				// The report itself is stored either way: a failed send must not make the worker resend it.
				// A defect is caught too: nothing in sending may turn a stored report into a 503.
				const notified = yield* notify(OrgId.make(org)).pipe(
					Effect.timeoutOption(SHADOW_NOTIFY_TIMEOUT),
					Effect.flatMap(
						Option.match({
							onNone: () =>
								Effect.logWarning("Smart Alerts shadow request failed").pipe(
									Effect.annotateLogs({ orgId: org, stage: "notify", error: "timed out" }),
									Effect.as({ sent: 0, failed: 0, expired: 0 }),
								),
							onSome: (result) => Effect.succeed(result),
						}),
					),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("Smart Alerts shadow request failed").pipe(
									Effect.annotateLogs({
										orgId: org,
										stage: "notify",
										error: summarizeCause(cause),
									}),
									Effect.as({ sent: 0, failed: 0, expired: 0 }),
								),
					),
				)
				// Counts only: service names and reasons are the org's data.
				yield* Effect.logInfo("Smart Alerts shadow report").pipe(
					Effect.annotateLogs({
						orgId: org,
						events: events.length,
						through,
						warmup,
						sent: notified.sent,
						sendFailures: notified.failed,
						// Pages and warnings that left the send window with nobody receiving them.
						expired: notified.expired,
					}),
				)
				return yield* HttpServerResponse.json({ stored: result.stored }, { headers })
			}
			const { org, start, end, kind } = input
			if (
				Num.remainder(start, 60) !== 0 ||
				Num.remainder(end, 60) !== 0 ||
				end <= start ||
				Num.subtract(end, start) > 600 ||
				end > Num.subtract(now, 120) ||
				start < Num.subtract(now, MAX_AGE_SECONDS)
			)
				return empty(400)
			if (!(yield* directory.allowed(org).pipe(Effect.mapError(() => "authorization"))))
				return empty(403)
			const [elapsed, result] = yield* run({
				tenant: systemTenant(OrgId.make(org), actor),
				kind,
				startTime: formatWarehouseDateTime(Num.multiply(start, 1000)),
				endTime: formatWarehouseDateTime(Num.multiply(end, 1000)),
			}).pipe(
				// The worker asks for the same minutes until they are read: name whose read is stuck, and on what.
				Effect.tapError((error) =>
					Effect.logWarning("Smart Alerts shadow read failed").pipe(
						Effect.annotateLogs({ kind, orgId: org, start, end, ...readFailure(error) }),
					),
				),
				Effect.mapError(() => kind),
				Effect.timed,
			)
			// The read has no span, so this line is its record.
			yield* Effect.logInfo("Smart Alerts shadow read").pipe(
				Effect.annotateLogs({ kind, orgId: org, durationMs: Duration.toMillis(elapsed) }),
			)
			return yield* HttpServerResponse.json({ rows: result.rows }, { headers })
		}).pipe(
			// The upstream error may contain SQL or a Clerk record. Only log a bounded stage label.
			Effect.tapError((stage) =>
				Effect.logWarning("Smart Alerts shadow request failed").pipe(
					Effect.annotateLogs({ stage: typeof stage === "string" ? stage : "response" }),
				),
			),
			Effect.orElseSucceed(() => empty(503)),
			// No spans from the route or anything below it: the worker would score them as Maple's own.
			Effect.withTracerEnabled(false),
		)

export const ShadowInternalRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const env = yield* Env
		const paid = yield* PaidOrgs
		const directory = shadowDirectory(env, paid)
		const token = Option.isSome(env.SHADOW_INTERNAL_TOKEN)
			? Redacted.value(env.SHADOW_INTERNAL_TOKEN.value)
			: undefined
		const audit = yield* AuditLogService
		const warehouse = yield* WarehouseQueryService
		const query = makeShadowRead(warehouse)
		const shadow = yield* SmartAlertsShadowService
		const notifier = yield* SmartAlertsNotifier
		yield* router.add(
			"POST",
			SMART_ALERTS_INTERNAL_PATH,
			shadowHandler(
				token,
				directory,
				(input) => query(input).pipe(Effect.provideService(AuditLogService, audit)),
				shadow.recordReport,
				notifier.notifyPending,
				shadow.notifiedOrgs,
			),
		)
	}),
)
