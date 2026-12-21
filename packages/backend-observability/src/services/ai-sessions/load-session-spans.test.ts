import { describe, expect, it } from "vitest"
import { Effect, Layer, Schema, String as Str } from "effect"
import {
	AiSessionSpan,
	AiSessionTooLargeError,
	GetAiSessionSpansResponse,
	OrgId,
	UserId,
	type GetAiSessionSpansRequest,
	type TenantContext,
} from "@maple/domain/http"
import { TinybirdDateTime } from "@maple/domain/query-engine"
import * as Policy from "@maple/domain/policy"
import { AiSessionReadService } from "./AiSessionReadService"
import { loadAiSessionSpans } from "./load-session-spans"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_session_load"),
	userId: Schema.decodeSync(UserId)("user_session_load"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const window = {
	startTime: Schema.decodeSync(TinybirdDateTime)("2026-11-25 10:00:00"),
	endTime: Schema.decodeSync(TinybirdDateTime)("2026-11-25 11:00:00"),
}

const span = (index: number) =>
	Schema.decodeSync(AiSessionSpan)({
		traceId: "trace",
		spanId: `span-${index}`,
		parentSpanId: "",
		spanName: "chat",
		spanKind: "Client",
		serviceName: "agent",
		timestamp: `2026-11-25 10:00:${Str.padStart(2, "0")(String(index))}`,
		durationMs: 10,
		statusCode: "Ok",
		statusMessage: "",
		isAiSpan: true,
		genAi: {},
	})

/** Spans so heavy that only `fits` of them come back under the byte cap, and never a second page. */
const heavySession = (fits: number, limits: Array<number>) =>
	Layer.mock(AiSessionReadService)({
		spans: (_tenant: TenantContext, request: GetAiSessionSpansRequest) => {
			limits.push(request.limit ?? 0)
			if (request.after !== undefined || (request.limit ?? 0) > fits) {
				return Effect.fail(
					new AiSessionTooLargeError({ sessionId: request.sessionId, message: "too large" }),
				)
			}
			const count = request.limit ?? 0
			return Effect.succeed(
				new GetAiSessionSpansResponse({
					data: Array.from({ length: count }, (_, index) => span(index)),
					nextCursor: { timestamp: "2026-11-25 10:00:59", spanId: "span-last" },
				}),
			)
		},
	})

describe("loadAiSessionSpans", () => {
	it("returns the session's beginning when even the smallest page trips the byte cap", async () => {
		const limits: Array<number> = []
		const loaded = await Effect.runPromise(
			loadAiSessionSpans(tenant, { sessionId: "heavy", window }).pipe(
				Effect.provide(heavySession(4, limits)),
			),
		)
		expect(loaded.truncated).toBe("too_large")
		expect(loaded.spans.length).toBeGreaterThan(0)
		expect(loaded.spans.length).toBeLessThanOrEqual(4)
	})

	it("adopts a server-shrunken page size and grows back after full pages", async () => {
		const limits: Array<number> = []
		let call = 0
		const layer = Layer.mock(AiSessionReadService)({
			spans: (_tenant: TenantContext, request: GetAiSessionSpansRequest) => {
				limits.push(request.limit ?? 0)
				call += 1
				if (call === 1) {
					return Effect.succeed(
						new GetAiSessionSpansResponse({
							data: Array.from({ length: 125 }, (_, index) => span(index)),
							nextCursor: { timestamp: "2026-11-25 10:00:59", spanId: "span-124" },
						}),
					)
				}
				if (call === 2) {
					return Effect.succeed(
						new GetAiSessionSpansResponse({
							data: Array.from({ length: 125 }, (_, index) => span(index + 125)),
							nextCursor: { timestamp: "2026-11-25 10:01:59", spanId: "span-249" },
						}),
					)
				}
				return Effect.succeed(
					new GetAiSessionSpansResponse({
						data: [span(250)],
					}),
				)
			},
		})
		const loaded = await Effect.runPromise(
			loadAiSessionSpans(tenant, { sessionId: "shrunk", window }).pipe(Effect.provide(layer)),
		)
		expect(loaded.truncated).toBe(false)
		expect(loaded.spans).toHaveLength(251)
		expect(limits).toEqual([2_000, 125, 250])
	})
})
