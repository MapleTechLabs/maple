import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import { MobileDevices, type MobileDeviceRow } from "@maple/db/tables"
import {
	MobileDeviceNotFoundError,
	MobileDevicePersistenceError,
	resolveMobileDevicePreferences,
	type MobilePlatform,
	type MobilePushEnvironment,
	type ResolvedMobileDevicePreferences,
} from "@maple/domain/http"
import { MobileDeviceId, type OrgId, type UserId } from "@maple/primitives"
import { Array as Arr, Clock, Context, Effect, Layer, Schema, Option } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"

/**
 * Registration and lookup for push-notification devices.
 *
 * Read paths (`listForOrg`) serve the alert fan-out and run inside the alerting
 * worker; write paths serve the app over `/v2/mobile_devices`. Both are here so
 * "which devices are live" has one definition.
 */

export interface MobileDevice {
	readonly id: MobileDeviceId
	readonly orgId: OrgId
	readonly userId: UserId
	readonly platform: MobilePlatform
	readonly token: string
	readonly environment: MobilePushEnvironment
	readonly bundleId: string
	readonly appVersion: string | null
	readonly deviceName: string | null
	/** ActivityKit push-to-start token, or null on a build/OS that has none. */
	readonly liveActivityStartToken: string | null
	readonly preferences: ResolvedMobileDevicePreferences
	readonly enabled: boolean
	readonly lastSeenAtMs: number
	readonly createdAtMs: number
	readonly updatedAtMs: number
}

export interface RegisterMobileDeviceInput {
	readonly platform: MobilePlatform
	readonly token: string
	readonly environment: MobilePushEnvironment
	readonly bundleId: string
	readonly appVersion?: string | undefined
	readonly deviceName?: string | undefined
	/** Absent keeps the stored token: an older app build must not erase it. */
	readonly liveActivityStartToken?: string | undefined
	/** Partial: absent keys keep the stored value (or the default on first registration). */
	readonly preferences?: Partial<ResolvedMobileDevicePreferences> | undefined
}

export interface MobileDevicesServiceApi {
	readonly register: (
		orgId: OrgId,
		userId: UserId,
		input: RegisterMobileDeviceInput,
	) => Effect.Effect<MobileDevice, MobileDevicePersistenceError>
	readonly unregister: (
		orgId: OrgId,
		userId: UserId,
		platform: MobilePlatform,
		token: string,
	) => Effect.Effect<MobileDevice, MobileDevicePersistenceError | MobileDeviceNotFoundError>
	readonly listForUser: (
		orgId: OrgId,
		userId: UserId,
	) => Effect.Effect<ReadonlyArray<MobileDevice>, MobileDevicePersistenceError>
	/** One device by its push token, or null. */
	readonly find: (
		orgId: OrgId,
		platform: MobilePlatform,
		token: string,
	) => Effect.Effect<MobileDevice | null, MobileDevicePersistenceError>
	/** Enabled devices only — what the fan-out sends to. */
	readonly listForOrg: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<MobileDevice>, MobileDevicePersistenceError>
	/** The platform said the token is dead; stop sending until the app re-registers it. */
	readonly disable: (
		orgId: OrgId,
		id: MobileDeviceId,
		reason: string,
		expected?: {
			readonly token: string
			readonly environment: MobilePushEnvironment
			readonly bundleId: string
			readonly updatedAt: number
		},
	) => Effect.Effect<void, MobileDevicePersistenceError>
	readonly markPushed: (
		orgId: OrgId,
		ids: ReadonlyArray<MobileDeviceId>,
	) => Effect.Effect<void, MobileDevicePersistenceError>
}

const makePersistenceError = makePersistenceErrorMapper(
	MobileDevicePersistenceError,
	"Mobile device persistence failed",
)

const decodeMobileDeviceId = Schema.decodeUnknownSync(MobileDeviceId)
const decodePlatform = Schema.decodeUnknownSync(Schema.Literals(["ios"]))
const decodeEnvironment = Schema.decodeUnknownSync(Schema.Literals(["sandbox", "production"]))

const toDevice = (row: MobileDeviceRow): MobileDevice => ({
	id: decodeMobileDeviceId(row.id),
	orgId: row.orgId,
	userId: row.userId,
	platform: decodePlatform(row.platform),
	token: row.token,
	environment: decodeEnvironment(row.environment),
	bundleId: row.bundleId,
	appVersion: row.appVersion,
	deviceName: row.deviceName,
	liveActivityStartToken: row.liveActivityStartToken,
	preferences: resolveMobileDevicePreferences(row.preferences),
	enabled: row.disabledAt === null,
	lastSeenAtMs: row.lastSeenAt,
	createdAtMs: row.createdAt,
	updatedAtMs: row.updatedAt,
})

const mergePreferences = (
	base: MobileDeviceRow["preferences"],
	patch: RegisterMobileDeviceInput["preferences"],
): MobileDeviceRow["preferences"] => ({
	...base,
	...Option.match(Option.fromUndefinedOr(patch?.criticalIncidents), {
		onNone: () => undefined,
		onSome: (criticalIncidents) => ({ criticalIncidents }),
	}),
	...Option.match(Option.fromUndefinedOr(patch?.warningIncidents), {
		onNone: () => undefined,
		onSome: (warningIncidents) => ({ warningIncidents }),
	}),
	...Option.match(Option.fromUndefinedOr(patch?.resolvedIncidents), {
		onNone: () => undefined,
		onSome: (resolvedIncidents) => ({ resolvedIncidents }),
	}),
	...Option.match(Option.fromUndefinedOr(patch?.newErrorIssues), {
		onNone: () => undefined,
		onSome: (newErrorIssues) => ({ newErrorIssues }),
	}),
	...Option.match(Option.fromUndefinedOr(patch?.anomalies), {
		onNone: () => undefined,
		onSome: (anomalies) => ({ anomalies }),
	}),
})

export class MobileDevicesService extends Context.Service<MobileDevicesService, MobileDevicesServiceApi>()(
	"@maple/backend/services/push/MobileDevicesService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "MobileDevicesService", makePersistenceError)

			const findRow = (orgId: OrgId, platform: MobilePlatform, token: string) =>
				dbExecute((db) =>
					db.run(
						PG.from(MobileDevices)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.platform.eq(platform), $.token.eq(token)])
							.limit(1),
					),
				).pipe(Effect.map((rows) => rows[0] ?? null))

			const register = Effect.fn("MobileDevicesService.register")(function* (
				orgId: OrgId,
				userId: UserId,
				input: RegisterMobileDeviceInput,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"tenant.userId": userId,
					"maple.push.platform": input.platform,
				})
				const now = yield* Clock.currentTimeMillis

				const registerOnce = dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const lockRow = () =>
								db
									.run(
										PG.from(MobileDevices)
											.select()
											.where(($) => [
												$.orgId.eq(orgId),
												$.platform.eq(input.platform),
												$.token.eq(input.token),
											])
											.limit(1)
											.forUpdate(),
									)
									.pipe(Effect.map((rows) => rows[0]))

							let existing = yield* lockRow()

							if (existing === undefined) {
								const preferences = mergePreferences({}, input.preferences)
								const [inserted] = yield* db.run(
									PG.insertInto(MobileDevices)
										.values({
											id: randomUUID(),
											orgId,
											userId,
											platform: input.platform,
											token: input.token,
											environment: input.environment,
											bundleId: input.bundleId,
											appVersion: input.appVersion ?? null,
											deviceName: input.deviceName ?? null,
											liveActivityStartToken: input.liveActivityStartToken ?? null,
											preferences,
											disabledAt: null,
											disabledReason: null,
											lastPushedAt: null,
											lastSeenAt: now,
											createdAt: now,
											updatedAt: now,
										})
										.onConflictDoNothing({ target: ["orgId", "platform", "token"] })
										.returning(),
								)
								if (inserted !== undefined) return inserted
								// Another registration inserted this token concurrently; lock and merge onto it.
								existing = yield* lockRow()
								if (existing === undefined) return null
							}

							const handedOver = existing.userId !== userId
							// Preferences merge over what is stored so a settings toggle can
							// send just the key it changed; the row keeps sparse storage so a
							// future default applies to devices that never expressed a choice.
							// When a shared phone changes user, reset prior preferences so the
							// prior user's toggles do not leak. Active Live Activities stay
							// open so incident resolution can still dismiss them via APNs.
							const preferences = mergePreferences(
								handedOver ? {} : existing.preferences,
								input.preferences,
							)
							const [updated] = yield* db.run(
								PG.update(MobileDevices)
									.set({
										// A token can move between users when a shared phone
										// signs in as someone else — the latest sign-in owns it.
										userId,
										environment: input.environment,
										bundleId: input.bundleId,
										appVersion: input.appVersion ?? existing.appVersion,
										deviceName: input.deviceName ?? existing.deviceName,
										liveActivityStartToken:
											input.liveActivityStartToken ?? existing.liveActivityStartToken,
										preferences,
										disabledAt: null,
										disabledReason: null,
										lastSeenAt: now,
										updatedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(existing.id)])
									.returning(),
							)
							return updated ?? existing
						}),
					),
				)

				const row = (yield* registerOnce) ?? (yield* registerOnce)
				if (row === null) {
					return yield* new MobileDevicePersistenceError({
						message: "Device insert returned no row",
					})
				}
				return toDevice(row)
			})

			const unregister = Effect.fn("MobileDevicesService.unregister")(function* (
				orgId: OrgId,
				userId: UserId,
				platform: MobilePlatform,
				token: string,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "tenant.userId": userId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(MobileDevices)
							.where(($) => [
								$.orgId.eq(orgId),
								$.userId.eq(userId),
								$.platform.eq(platform),
								$.token.eq(token),
							])
							.returning(),
					),
				)
				const row = rows[0]
				if (row === undefined) {
					return yield* new MobileDeviceNotFoundError({ message: "Device not registered", token })
				}
				return toDevice(row)
			})

			const find = Effect.fn("MobileDevicesService.find")(function* (
				orgId: OrgId,
				platform: MobilePlatform,
				token: string,
			) {
				const row = yield* findRow(orgId, platform, token)
				return row === null ? null : toDevice(row)
			})

			const listForUser = Effect.fn("MobileDevicesService.listForUser")(function* (
				orgId: OrgId,
				userId: UserId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "tenant.userId": userId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(MobileDevices)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.userId.eq(userId)]),
					),
				)
				return Arr.map(rows, toDevice)
			})

			const listForOrg = Effect.fn("MobileDevicesService.listForOrg")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(MobileDevices)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.disabledAt.isNull()]),
					),
				)
				return Arr.map(rows, toDevice)
			})

			const disable = Effect.fn("MobileDevicesService.disable")(function* (
				orgId: OrgId,
				id: MobileDeviceId,
				reason: string,
				expected?: {
					readonly token: string
					readonly environment: MobilePushEnvironment
					readonly bundleId: string
					readonly updatedAt: number
				},
			) {
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(MobileDevices)
							.set({ disabledAt: now, disabledReason: reason, updatedAt: now })
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(id),
								...(expected === undefined
									? []
									: [
											$.token.eq(expected.token),
											$.environment.eq(expected.environment),
											$.bundleId.eq(expected.bundleId),
											$.updatedAt.eq(expected.updatedAt),
										]),
							]),
					),
				)
			})

			const markPushed = Effect.fn("MobileDevicesService.markPushed")(function* (
				orgId: OrgId,
				ids: ReadonlyArray<MobileDeviceId>,
			) {
				if (ids.length === 0) return
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(MobileDevices)
							.set({ lastPushedAt: now })
							.where(($) => [$.orgId.eq(orgId), PG.inList($.id, ids)]),
					),
				)
			})

			return {
				register,
				unregister,
				find,
				listForUser,
				listForOrg,
				disable,
				markPushed,
			} satisfies MobileDevicesServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
