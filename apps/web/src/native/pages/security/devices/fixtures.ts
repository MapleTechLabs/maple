// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Devices page on fixture data, for its tests and lab entries: no API. */
import {
	type DevicesResponse,
	IntegrationsForbiddenError,
	IntegrationsPersistenceError,
} from "@maple/domain/http"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import {
	allClearDevices,
	authFailedDevices,
	firstSyncDevices,
	freeDevices,
	notConnectedDevices,
	premiumDevices,
	staleAllClearDevices,
	syncErrorDevices,
	twoSourceDevices,
} from "../../../../lab/security-devices-fixture"
import { appRequestsLayer } from "../../../app-requests"
import { ListDevices, ReadDevicesClock } from "../../../queries/security-devices"
import { SECURITY_NOW_MS, silentAppRequests } from "../fixtures"
import { DevicesPageNoDeps } from "./DevicesPage"
import { RetryDevices } from "./messages"

/** The findings read's answer; `null` never answers (still loading). */
export type DevicesFixture = Effect.Effect<typeof DevicesResponse.Type, LoadFailure> | null

const fixtureData = (devices: DevicesFixture) =>
	Layer.mergeAll(
		ListDevices.toLayer(() => devices ?? Effect.never),
		ReadDevicesClock.toLayer(() => Effect.succeed(SECURITY_NOW_MS)),
		RetryDevices.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped. */
export const devicesFixtureLayer = (devices: DevicesFixture) =>
	Layer.mergeAll(fixtureData(devices), silentAppRequests)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const devicesIslandFixturePage = (devices: DevicesFixture) =>
	DevicesPageNoDeps.pipe(Component.provide([fixtureData(devices), ...appRequestsLayer]))

const ok = (devices: typeof DevicesResponse.Type): DevicesFixture => Effect.succeed(devices)
const now = SECURITY_NOW_MS

/** Each state the page draws, as the lab and the baselines name it. */
export const DEVICES_STATES: ReadonlyArray<readonly [string, DevicesFixture]> = [
	["premium", ok(premiumDevices(now))],
	["free", ok(freeDevices(now))],
	["two-sources", ok(twoSourceDevices(now))],
	["not-connected", ok(notConnectedDevices)],
	["first-sync", ok(firstSyncDevices(now))],
	["auth-failed", ok(authFailedDevices(now))],
	["sync-error", ok(syncErrorDevices(now))],
	["all-clear", ok(allClearDevices(now))],
	["all-clear-stale", ok(staleAllClearDevices(now))],
	[
		"forbidden",
		Effect.fail(toLoadFailure(new IntegrationsForbiddenError({ message: "Missing security:manage" }))),
	],
	["error", Effect.fail(toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" })))],
	["loading", null],
]
