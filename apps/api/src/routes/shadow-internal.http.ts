import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Clock, Effect, Option, Redacted, Schema, Number as Num } from "effect"
import { formatWarehouseDateTime } from "@maple/query-engine/datetime"
import { OrgId, UserId } from "@maple/domain/http"
import { ScraperInternalToken } from "@maple/infra/secrets"
import { deriveShadowToken } from "@maple/infra/secret-slot-keys"
import { Env } from "@maple/backend/platform/Env"
import { readBoundedText } from "@maple/backend/http/bounded-body"
import { isValidInternalBearer } from "@maple/backend/services/auth/internal-auth"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"
import { shadowDirectory } from "@maple/backend/services/org/shadow-directory"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { makeRunAuditedRawSql } from "@maple/backend/services/warehouse/audited-raw-sql"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { shadowQueries } from "@maple/backend/services/warehouse/shadow-queries"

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
		run: (
			input: Parameters<ReturnType<typeof makeRunAuditedRawSql>>[0],
		) => Effect.Effect<{ readonly rows: unknown; readonly rowCount: number }, E, R>,
	) =>
	(req: HttpServerRequest.HttpServerRequest) =>
		Effect.gen(function* () {
			if (!directory || !isValidInternalBearer(req.headers.authorization, token)) return empty(401)
			const decoded = yield* readBoundedText(req, 1024).pipe(Effect.flatMap(decode), Effect.option)
			if (Option.isNone(decoded)) return empty(400)
			const input = decoded.value
			if (input.kind === "discover") {
				const page = yield* directory.page(input.offset)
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
			if (!(yield* directory.allowed(org))) return empty(403)
			const result = yield* run({
				tenant: systemTenant(OrgId.make(org), actor),
				sql: shadowQueries[kind],
				startTime: formatWarehouseDateTime(Num.multiply(start, 1000)),
				endTime: formatWarehouseDateTime(Num.multiply(end, 1000)),
				context: "smart_alerts.shadow",
			})
			if (result.rowCount > 80) return empty(503)
			return yield* HttpServerResponse.json({ rows: result.rows }, { headers })
		}).pipe(Effect.orElseSucceed(() => empty(503)))

export const ShadowInternalRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const env = yield* Env
		const directory = shadowDirectory(env)
		const master = yield* ScraperInternalToken
		const token =
			Option.isSome(master) && directory
				? Redacted.value(deriveShadowToken(master.value).value)
				: undefined
		const audit = yield* AuditLogService
		const warehouse = yield* WarehouseQueryService
		const query = makeRunAuditedRawSql(warehouse)
		yield* router.add(
			"POST",
			"/api/internal/smart-alerts",
			shadowHandler(token, directory, (input) =>
				query(input).pipe(Effect.provideService(AuditLogService, audit)),
			),
		)
	}),
)
