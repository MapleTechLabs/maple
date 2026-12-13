// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Vercel project page's Story and HtmlScene set-up, shared by its story tests. */
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { type Steps, Story } from "effect/ui/testing"
import type { VercelDeploymentSummary, VercelIntegrationStatus } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-client"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, DateTime, Array as Arr, Effect, Option, Schema } from "effect"
import {
	VERCEL_ALL_DRAINS_STATUS,
	VERCEL_API_AI_GATEWAY,
	VERCEL_API_DEPLOYMENTS,
	VERCEL_API_DETAIL,
	VERCEL_BREAKDOWN,
	VERCEL_BUCKETS,
	VERCEL_DEPENDENCIES,
	VERCEL_FUNCTION_BUCKETS,
	VERCEL_FUNCTIONS,
	VERCEL_LATENCY_BUCKETS,
	VERCEL_PROJECT_SPEED_INSIGHTS,
	VERCEL_PROJECTS,
	VERCEL_WEB_ANALYTICS,
} from "../../../lab/vercel-infra-fixtures"
import { Navigate } from "../../../app-requests"
import { RetryVercel } from "../../../queries/vercel"
import { orgId, type VercelProjectSearch } from "./fixture-data"
import { vercelProjectFixtureProps } from "./fixtures"
import { VercelProjectPageNoDeps } from "./VercelProjectPage"

/** The fixtures' own day: their buckets and deploys are relative to when they load. */
export const WINDOW = {
	startTime: formatWarehouseDateTime(toEpochMs(VERCEL_BUCKETS[0]?.bucket ?? "")),
	endTime: formatWarehouseDateTime(
		Num.sum(
			toEpochMs(VERCEL_BUCKETS[Num.decrement(VERCEL_BUCKETS.length)]?.bucket ?? ""),
			Num.multiply(15, 60_000),
		),
	),
}
const windowAnswer = () => ({
	window: WINDOW,
	nowMs: DateTime.nowUnsafe().epochMilliseconds,
	locale: "en-US",
})

type Info = { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> }

/** A query's args for the current Model and props; `undefined` while it is disabled. */
export const argsOf = (s: Info, name: string) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(s.queryInfo, (info) => info.name === name),
			(info) => info.args,
		),
	)

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A query's args as JSON, to look for a value in them. */
export const argsText = (s: Info, name: string): string => encodeJson(argsOf(s, name) ?? null)

export const READS = [
	"deployments",
	"projects",
	"buckets",
	"latency",
	"breakdown",
	"detail",
	"aiGateway",
	"functions",
	"functionSeries",
	"dependencies",
	"speedInsights",
	"webAnalytics",
] as const
export type ReadName = (typeof READS)[number]

/** The reads the page makes now, sorted. */
export const enabledReads = (s: Info): ReadonlyArray<ReadName> =>
	Arr.filter(READS, (name) => argsOf(s, name) !== undefined)

export type Options = Readonly<{
	search?: VercelProjectSearch
	status?: VercelIntegrationStatus
	deployments?: ReadonlyArray<VercelDeploymentSummary>
	/** Reads answered with a failure instead. */
	failing?: ReadonlyArray<ReadName>
	/** The status read fails. */
	statusFails?: boolean
}>

const answer = <S extends Steps.Steps<typeof VercelProjectPageNoDeps>>(s: S, options: Options) => {
	s.loaded("window", windowAnswer())
	if (options.statusFails === true) s.loadFailed("status", toLoadFailure("boom"))
	else s.loaded("status", options.status ?? VERCEL_ALL_DRAINS_STATUS)
	s.keepPending("chartRuntime").keepPending("themeColors")
	const reads = enabledReads(s)
	const ok = (name: ReadName) => reads.includes(name) && options.failing?.includes(name) !== true
	Arr.forEach(reads, (name) => {
		if (options.failing?.includes(name) === true) s.loadFailed(name, toLoadFailure("boom"))
	})
	if (ok("deployments")) s.loaded("deployments", options.deployments ?? VERCEL_API_DEPLOYMENTS)
	if (ok("projects")) s.loaded("projects", VERCEL_PROJECTS)
	if (ok("buckets")) s.loaded("buckets", VERCEL_BUCKETS)
	if (ok("latency")) s.loaded("latency", VERCEL_LATENCY_BUCKETS)
	if (ok("breakdown")) s.loaded("breakdown", VERCEL_BREAKDOWN.rows)
	if (ok("detail")) s.loaded("detail", VERCEL_API_DETAIL)
	if (ok("aiGateway")) s.loaded("aiGateway", VERCEL_API_AI_GATEWAY)
	if (ok("functions")) s.loaded("functions", VERCEL_FUNCTIONS)
	if (ok("functionSeries")) s.loaded("functionSeries", VERCEL_FUNCTION_BUCKETS)
	if (ok("dependencies")) s.loaded("dependencies", VERCEL_DEPENDENCIES)
	if (ok("speedInsights")) s.loaded("speedInsights", VERCEL_PROJECT_SPEED_INSIGHTS)
	if (ok("webAnalytics")) s.loaded("webAnalytics", VERCEL_WEB_ANALYTICS)
	return s
}

const props = (search: VercelProjectSearch) => vercelProjectFixtureProps(orgId, { search })

/** The page drawn on its reads' answers; the charts' runtime stays pending, so no chart mounts. */
export const drawn = (options: Options = {}) =>
	Effect.map(HtmlScene.make(VercelProjectPageNoDeps, props(options.search ?? {})), (s) =>
		answer(s, options),
	)

/** The page's Model steps on the same answers. */
export const listed = (options: Options = {}) =>
	Effect.map(Story.make(VercelProjectPageNoDeps, props(options.search ?? {})), (s) => answer(s, options))

/** The reads a tab makes once its window and the status are in, every one left pending. */
export const readsFor = (search: VercelProjectSearch, status: VercelIntegrationStatus) =>
	Effect.gen(function* () {
		const s = yield* Story.make(VercelProjectPageNoDeps, props(search))
		s.loaded("window", windowAnswer())
		s.loaded("status", status)
		s.keepPending("chartRuntime").keepPending("themeColors")
		const reads = enabledReads(s)
		Arr.forEach(reads, (name) => s.keepPending(name))
		return reads
	})

type Listed = Effect.Success<ReturnType<typeof listed>>

const pendingArgs = (s: Listed, key: string) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (pending) => pending.command.name === key))?.command.args

/** The pending navigation's URL, resolved. */
export const navigatedTo = (s: Listed): string => {
	const args = pendingArgs(s, Navigate.key)
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

/** The pending retry's slots, resolved. */
export const retried = (s: Listed): string => {
	const args = pendingArgs(s, RetryVercel.key)
	s.resolve(RetryVercel, Component.noop)
	return typeof args === "object" && args !== null && "slots" in args ? String(args.slots) : ""
}
