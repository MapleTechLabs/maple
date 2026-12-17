import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Clock, Duration, Effect, Option, Redacted, Schema, Number as Num } from "effect"
import { formatWarehouseDateTime } from "@maple/query-engine/datetime"
import { OrgId, UserId } from "@maple/domain/http"
import { Env } from "@maple/backend/platform/Env"
import { readBoundedText } from "@maple/backend/http/bounded-body"
import { isValidInternalBearer } from "@maple/backend/services/auth/internal-auth"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"
import { shadowDirectory } from "@maple/backend/services/org/shadow-directory"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { makeShadowRead, type ShadowInput } from "@maple/backend/services/warehouse/shadow-queries"
import { SMART_ALERTS_INTERNAL_PATH } from "../http/api-observability"

const integer = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
const decode = Schema.decodeUnknownEffect(
	Schema.fromJsonString(
		Schema.Union([
			Schema.Struct({ kind: Schema.Literal("discover"), offset: integer }),
			Schema.Struct({
				kind: Schema.Literals(["traces", "context"]),
				org: Schema.String.check(Schema.isPattern(/^org_[A-Za-z0-9]{1,100}$/)),
				start: integer,
				end: integer,
			}),
		]),
	),
	{ onExcessProperty: "error" },
)
const actor = UserId.make("system-smart-alerts")
const empty = (status: number) => HttpServerResponse.empty({ status })
const headers = { "cache-control": "private, no-store" }

export const shadowHandler =
	<E, R>(
		token: string | undefined,
		directory: ReturnType<typeof shadowDirectory>,
		run: (input: ShadowInput) => Effect.Effect<{ readonly rows: unknown }, E, R>,
	) =>
	(req: HttpServerRequest.HttpServerRequest) =>
		Effect.gen(function* () {
			if (!directory || !isValidInternalBearer(req.headers.authorization, token)) return empty(401)
			const decoded = yield* readBoundedText(req, 1024).pipe(Effect.flatMap(decode), Effect.option)
			if (Option.isNone(decoded)) return empty(400)
			const input = decoded.value
			if (input.kind === "discover") {
				const page = yield* directory.page(input.offset).pipe(Effect.mapError(() => "discovery"))
				return yield* HttpServerResponse.json(page, { headers })
			}
			const { org, start, end, kind } = input
			const millis = yield* Clock.currentTimeMillis
			const now = Math.floor(Num.divideUnsafe(millis, 1000))
			if (
				Num.remainder(start, 60) !== 0 ||
				Num.remainder(end, 60) !== 0 ||
				end <= start ||
				Num.subtract(end, start) > 600 ||
				end > Num.subtract(now, 120) ||
				start < Num.subtract(now, 691200)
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
				Effect.logWarning("Smart Alerts shadow read failed").pipe(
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
		const directory = shadowDirectory(env)
		const token = Option.isSome(env.SHADOW_INTERNAL_TOKEN)
			? Redacted.value(env.SHADOW_INTERNAL_TOKEN.value)
			: undefined
		const audit = yield* AuditLogService
		const warehouse = yield* WarehouseQueryService
		const query = makeShadowRead(warehouse)
		yield* router.add(
			"POST",
			SMART_ALERTS_INTERNAL_PATH,
			shadowHandler(token, directory, (input) =>
				query(input).pipe(Effect.provideService(AuditLogService, audit)),
			),
		)
	}),
)
