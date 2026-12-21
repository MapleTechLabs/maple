import * as Policy from "@maple/domain/policy"
import { expect, it } from "@effect/vitest"
import { HttpServerRequest } from "effect/http"
import type { TenantContext } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { makeMemoryAuditLog } from "@maple/backend-core/audit/AuditLogService"
import { recordImpersonation } from "./impersonation-audit"

const ORG = Schema.decodeSync(OrgId)("org_impersonation_test")
const USER = Schema.decodeSync(UserId)("user_impersonated")

const request = () =>
	HttpServerRequest.fromWeb(
		new Request("https://api.test/api/dashboards", { headers: { "cf-ray": "ray-imp" } }),
	)

const tenant = (sessionId: string | undefined): TenantContext => ({
	orgId: ORG,
	userId: USER,
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "clerk",
	...Option.match(Option.fromUndefinedOr(sessionId), {
		onNone: () => undefined,
		onSome: (sessionId) => ({ impersonation: { actorId: "user_support", sessionId } }),
	}),
})

it.effect("recordImpersonation", () =>
	Effect.gen(function* () {
		{
			// records one entry per impersonated session, not one per request
			const audit = makeMemoryAuditLog()
			yield* recordImpersonation(audit, request(), tenant("sess_once"), "dashboard")
			yield* recordImpersonation(audit, request(), tenant("sess_once"), "dashboard")
			yield* recordImpersonation(audit, request(), tenant("sess_other"), "dashboard")

			const entries = yield* audit.list(ORG, { limit: 10, offset: 0 })
			const sessions = Arr.map(entries, (entry) => entry.metadata?.["sessionId"])
			expect(sessions).toHaveLength(2)
			expect(sessions).toEqual(expect.arrayContaining(["sess_once", "sess_other"]))
			const first = Option.getOrUndefined(
				Arr.findFirst(entries, (entry) => entry.metadata?.["sessionId"] === "sess_once"),
			)
			expect(first?.action).toBe("auth.impersonation")
			expect(first?.affectedUserId).toBe(USER)
			expect(first?.metadata).toMatchObject({ impersonatorId: "user_support" })
			expect(first?.requestId).toBe("ray-imp")
		}
		{
			// records every request of an impersonation with no session id
			const audit = makeMemoryAuditLog()
			yield* recordImpersonation(audit, request(), tenant("unknown"), "dashboard")
			yield* recordImpersonation(audit, request(), tenant("unknown"), "dashboard")
			expect(yield* audit.list(ORG, { limit: 10, offset: 0 })).toHaveLength(2)
		}
		{
			// records nothing for an ordinary session
			const audit = makeMemoryAuditLog()
			yield* recordImpersonation(audit, request(), tenant(undefined), "dashboard")
			expect(yield* audit.list(ORG, { limit: 10, offset: 0 })).toHaveLength(0)
		}
	}),
)
