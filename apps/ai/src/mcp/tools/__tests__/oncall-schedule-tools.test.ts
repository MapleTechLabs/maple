/**
 * The on-call tools through the registry: layer input decoded to the service request, people
 * rendered by display name, schedules found by name, and service failures as parameter errors.
 */
import { expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { DateTime, Array as Arr, Context, Effect, Layer, Schema } from "effect"
import {
	AlertValidationError,
	OnCallAtResponse,
	OnCallOverrideDocument,
	OnCallOverrideId,
	OnCallOverrideNotFoundError,
	OnCallScheduleDocument,
	OnCallScheduleId,
	OnCallScheduleInUseError,
	OnCallScheduleNotFoundError,
	EscalationChainId,
	OnCallSchedulesListResponse,
	OnCallShiftDocument,
	OnCallShiftsResponse,
	OrgId,
	UserId,
	type OnCallOverrideCreateRequest,
	type OnCallScheduleCreateRequest,
	type OnCallScheduleUpdateRequest,
} from "@maple/domain/http"
import { encodePublicId } from "@maple/domain/http/v2"
import { WhoIsOnCallOutput } from "@maple/mcp-outputs"
import { OnCallSchedulesService } from "@maple/backend-alerting/OnCallSchedulesService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"
import type { McpToolResult } from "../types"

const SCHEDULE_ID = "5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d"
const OVERRIDE_ID = "6b5c4d3e-2f10-4b8c-9d8e-7f6a5b4c3d2e"
const MISSING_ID = "9b8c7d6e-5f4a-4b3c-9d2e-1f0a9b8c7d6e"
const NOW = "2026-11-06T10:00:00.000Z"
const WEEK = {
	name: "Primary",
	participants: ["user_ana", "user_ben", "user_chen"],
	rotation: { kind: "weekly", handoffWeekday: "mon", handoffTime: "09:00" },
	startsAt: Date.parse("2026-11-09T08:00:00Z"),
} as const

const scheduleDoc = (overrides: Partial<typeof OnCallScheduleDocument.Encoded> = {}) =>
	Schema.decodeSync(OnCallScheduleDocument)({
		id: SCHEDULE_ID,
		name: "Checkout primary",
		description: null,
		timeZone: "Europe/Berlin",
		layers: [WEEK],
		onCallNow: {
			userId: "user_ana",
			startsAt: "2026-11-09T08:00:00.000Z",
			endsAt: "2026-11-16T08:00:00.000Z",
		},
		coverageGaps: [],
		departedUserIds: [],
		calendarFeedCreatedAt: null,
		chainIds: [],
		createdAt: NOW,
		updatedAt: NOW,
		...overrides,
	})

const notFound = (id: string) =>
	new OnCallScheduleNotFoundError({
		message: "On-call schedule not found",
		scheduleId: Schema.decodeSync(OnCallScheduleId)(id),
	})

interface Seen {
	/** Replaces fields of the one schedule the listing returns. */
	schedule?: Partial<typeof OnCallScheduleDocument.Encoded>
	created?: OnCallScheduleCreateRequest
	updated?: OnCallScheduleUpdateRequest
	overrideCreated?: OnCallOverrideCreateRequest
	deletedSchedule?: string
	deletedOverride?: string
	onCallAt?: number
	/** The service refuses writes as an unknown member. */
	rejectMember?: boolean
	/** An escalation chain still pages the schedule. */
	inUse?: boolean
	/** The effective shifts the service resolves from; defaults to `OVERRIDE_THEN_ANA`. */
	timeline?: ReadonlyArray<typeof OnCallShiftDocument.Encoded>
}

// Ben's evening override, then Ana's layer shift from the next morning.
const OVERRIDE_THEN_ANA: ReadonlyArray<typeof OnCallShiftDocument.Encoded> = [
	{
		userId: "user_ben",
		startsAt: "2026-11-12T17:00:00.000Z",
		endsAt: "2026-11-13T08:00:00.000Z",
		source: { kind: "override", overrideId: OVERRIDE_ID },
	},
	{
		userId: "user_ana",
		startsAt: "2026-11-13T08:00:00.000Z",
		endsAt: "2026-11-16T08:00:00.000Z",
		source: { kind: "layer", layerIndex: 0 },
	},
]

const timelineOf = (seen: Seen) => seen.timeline ?? OVERRIDE_THEN_ANA

const rejectMember = () => {
	const message = "Not members of this workspace: user_zed"
	return Effect.fail(new AlertValidationError({ message, details: [message] }))
}

const layer = (seen: Seen) =>
	Layer.mergeAll(
		Layer.succeed(CurrentMcpTenant, {
			orgId: Schema.decodeSync(OrgId)("org_tools"),
			userId: Schema.decodeSync(UserId)("user_tools"),
			roles: [],
			// The services are mocked; what a role may change is the registry's, tested on its own.
			permissions: Policy.allPermissions,
			authMode: "self_hosted",
		}),
		Layer.mock(OnCallSchedulesService)({
			memberNames: () =>
				Effect.succeed(
					new Map([
						["user_ana", "Ana Alves"],
						["user_ben", "Ben Brook"],
					]),
				),
			list: () =>
				Effect.succeed(new OnCallSchedulesListResponse({ schedules: [scheduleDoc(seen.schedule)] })),
			get: (_org, id) =>
				id === SCHEDULE_ID ? Effect.succeed(scheduleDoc()) : Effect.fail(notFound(id)),
			create: (_org, _user, _roles, request) => {
				seen.created = request
				if (seen.rejectMember === true) return rejectMember()
				return Effect.succeed(scheduleDoc({ name: request.name, timeZone: request.timeZone }))
			},
			update: (_org, _user, _roles, id, request) => {
				seen.updated = request
				return id === SCHEDULE_ID ? Effect.succeed(scheduleDoc()) : Effect.fail(notFound(id))
			},
			delete: (_org, _roles, id) => {
				seen.deletedSchedule = id
				return seen.inUse === true
					? Effect.fail(
							new OnCallScheduleInUseError({
								message: "in use",
								scheduleId: Schema.decodeSync(OnCallScheduleId)(id),
								chainIds: [
									Schema.decodeSync(EscalationChainId)(
										"3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b",
									),
								],
								chainNames: ["API escalation"],
							}),
						)
					: Effect.void
			},
			onCallAt: (_org, _id, atMs) => {
				seen.onCallAt ??= atMs
				const shift = timelineOf(seen).find(
					(s) => Date.parse(s.startsAt) <= atMs && atMs < Date.parse(s.endsAt),
				)
				return Effect.succeed(
					Schema.decodeSync(OnCallAtResponse)({
						at: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
						shift: shift ?? null,
					}),
				)
			},
			shifts: (_org, _id, fromMs, toMs) =>
				Effect.succeed(
					Schema.decodeSync(OnCallShiftsResponse)({
						from: DateTime.formatIso(DateTime.makeUnsafe(fromMs)),
						to: DateTime.formatIso(DateTime.makeUnsafe(toMs)),
						layers: [],
						final: timelineOf(seen).filter(
							(s) => Date.parse(s.endsAt) > fromMs && Date.parse(s.startsAt) < toMs,
						),
					}),
				),
			createOverride: (_org, _user, _roles, id, request) => {
				seen.overrideCreated = request
				if (seen.rejectMember === true) return rejectMember()
				return Effect.succeed(
					Schema.decodeSync(OnCallOverrideDocument)({
						id: OVERRIDE_ID,
						scheduleId: id,
						userId: request.userId,
						startsAt: DateTime.formatIso(DateTime.makeUnsafe(request.startsAt)),
						endsAt: DateTime.formatIso(DateTime.makeUnsafe(request.endsAt)),
						createdBy: "user_tools",
						createdAt: NOW,
					}),
				)
			},
			deleteOverride: (_org, _roles, _id, overrideId) => {
				seen.deletedOverride = overrideId
				return overrideId === OVERRIDE_ID
					? Effect.void
					: Effect.fail(
							new OnCallOverrideNotFoundError({
								message: "On-call override not found",
								overrideId: Schema.decodeSync(OnCallOverrideId)(overrideId),
							}),
						)
			},
		}),
	)

// The registry's requirement union names every tool's services; these tools reach only the
// ones `layer` provides, so the rest are left absent (a defect if ever reached).
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const run = (name: string, params: unknown, seen: Seen) =>
	Effect.runPromise(
		executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(
			Effect.provide(layer(seen)),
			Effect.result,
			withoutUnreachedServices,
		),
	)

const ok = async (name: string, params: unknown, seen: Seen = {}) => {
	const result = await run(name, params, seen)
	if (result._tag !== "Success") throw new Error(`${name} failed: ${JSON.stringify(result.failure)}`)
	return result.success
}

const invalidParameter = (result: Awaited<ReturnType<typeof run>>) =>
	result._tag === "Failure" && "parameter" in result.failure ? result.failure.parameter : undefined

const text = (result: McpToolResult) => result.content[0]?.text ?? ""

it("on-call schedule tools", async () => {
	{
		// list_oncall_schedules says a gap list cut at its cap may be longer
		const gap = (day: number) => ({
			startsAt: `2026-11-${String(day).padStart(2, "0")}T16:00:00.000Z`,
			endsAt: `2026-11-${String(day).padStart(2, "0")}T18:00:00.000Z`,
		})
		const capped = await ok(
			"list_oncall_schedules",
			{},
			{ schedule: { coverageGaps: Arr.map(Arr.range(1, 20), gap) } },
		)
		expect(text(capped)).toContain("20 or more gaps with nobody on call")
		const few = await ok(
			"list_oncall_schedules",
			{},
			{ schedule: { coverageGaps: Arr.map(Arr.range(1, 3), gap) } },
		)
		expect(text(few)).toContain("3 gaps with nobody on call")
		// an override names people by id, so each layer lists them with it
		expect(text(few)).toContain("Ana Alves (user_ana), Ben Brook (user_ben)")
	}
	{
		// who_is_on_call finds the first shift after a gap and says when nothing follows
		const gap = await ok("who_is_on_call", { schedule: SCHEDULE_ID, at: "2026-11-12 10:00:00" })
		expect(text(gap)).toContain("Nobody is on call")
		expect(text(gap)).toContain(
			"Ben Brook (user_ben) from 2026-11-12T17:00:00.000Z until 2026-11-13T08:00:00.000Z",
		)
		// an override names its ID, which remove_override needs
		expect(
			text(await ok("who_is_on_call", { schedule: SCHEDULE_ID, at: "2026-11-12 18:00:00" })),
		).toContain(`through an override (${OVERRIDE_ID})`)
		const last = await ok("who_is_on_call", { schedule: SCHEDULE_ID, at: "2026-11-14 10:00:00" })
		const output = Schema.decodeUnknownSync(WhoIsOnCallOutput)(last.structuredContent)
		expect([output.onCall?.user.userId, output.next]).toEqual(["user_ana", null])
		expect(text(last)).toContain("no handoff within two weeks")
	}
	{
		// update_oncall_schedule sends only the given fields and needs at least one
		const seen: Seen = {}
		await ok(
			"update_oncall_schedule",
			{ schedule_id: encodePublicId("onc", SCHEDULE_ID), name: "Renamed" },
			seen,
		)
		expect(seen.updated).toEqual({ name: "Renamed" })
		const nothing = await run("update_oncall_schedule", { schedule_id: SCHEDULE_ID }, {})
		expect(invalidParameter(nothing)).toBe("layers")
		const missing = await run("update_oncall_schedule", { schedule_id: MISSING_ID, name: "x" }, {})
		expect(invalidParameter(missing)).toBe("schedule_id")
	}
})
