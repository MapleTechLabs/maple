// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Exposure and Runtimes tabs on fixture data, for their tests and lab entries: no API. */
import { Component } from "effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { emptyExposureOf, exposureOf, runtimesOf } from "../../../lab/security-telemetry-fixture"
import { appRequestsLayer } from "../../../app-requests"
import { ReadTelemetryClock, SecurityExposure, SecurityRuntimes } from "../../../queries/security-telemetry"
import { SECURITY_NOW_MS } from "../fixtures"
import type { Exposure, Runtimes } from "./derive"
import { RetryTelemetry } from "./messages"
import { type TelemetryTab, TelemetryPageNoDeps } from "./TelemetryPage"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type TelemetryFixture = Readonly<{
	tab: TelemetryTab
	exposure?: Answer<Exposure>
	runtimes?: Answer<Runtimes>
}>

const fixtureData = (fixture: TelemetryFixture) =>
	Layer.mergeAll(
		SecurityExposure.toLayer(() => fixture.exposure ?? Effect.never),
		SecurityRuntimes.toLayer(() => fixture.runtimes ?? Effect.never),
		ReadTelemetryClock.toLayer(() => Effect.succeed(SECURITY_NOW_MS)),
		RetryTelemetry.toLayer(() => Effect.void),
	)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const telemetryIslandFixturePage = (fixture: TelemetryFixture) =>
	TelemetryPageNoDeps.pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

const now = SECURITY_NOW_MS

export const TELEMETRY_STATES: ReadonlyArray<readonly [string, TelemetryFixture]> = [
	["exposure", { tab: "exposure", exposure: Effect.succeed(exposureOf(now)) }],
	["exposure-empty", { tab: "exposure", exposure: Effect.succeed(emptyExposureOf()) }],
	["runtimes", { tab: "runtimes", runtimes: Effect.succeed(runtimesOf(now)) }],
]
