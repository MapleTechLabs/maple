// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Session rows, facets and fixture reads for the Local sessions page's tests and baselines. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, DateTime, Effect, Layer } from "effect"
import type { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { RootRequests, Navigate, RefetchedInPlace, RememberRange, RequestPresence } from "../../requests"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import { ListLocalSessions, ReadLocalSessionFacets, RefreshSessions } from "./def"

export type FixtureSessionRow = Readonly<{
	sessionId: string
	startTime: DateTime.Utc
	durationMs: number | null
	status: string
	lastActivityAt: DateTime.Utc | null
	userId: string
	userName: string
	userEmail: string
	urlInitial: string
	browserName: string
	osName: string
	deviceType: string
	pageViews: number
	clickCount: number
	errorCount: number
	traceCount: number
}>

const ago = (ms: number) => DateTime.makeUnsafe(Num.subtract(TEST_NOW_MS, ms))

export const sessionRow = (index: number, overrides: Partial<FixtureSessionRow> = {}): FixtureSessionRow => ({
	sessionId: `sess-${index}-4f1c2a9b`,
	startTime: ago(Num.multiply(60_000, Num.increment(index))),
	durationMs: 45_000,
	status: "ended",
	lastActivityAt: null,
	userId: "",
	userName: "",
	userEmail: "",
	urlInitial: "https://shop.example.com/cart",
	browserName: "Chrome",
	osName: "macOS",
	deviceType: "desktop",
	pageViews: 3,
	clickCount: 12,
	errorCount: 0,
	traceCount: 0,
	...overrides,
})

export const FIXTURE_SESSIONS: ReadonlyArray<FixtureSessionRow> = [
	sessionRow(0, {
		userName: "Ada Lovelace",
		status: "active",
		durationMs: null,
		lastActivityAt: ago(5_000),
		traceCount: 4,
		errorCount: 2,
	}),
	sessionRow(1, {
		userEmail: "grace@example.com",
		deviceType: "mobile",
		browserName: "Safari",
		osName: "iOS",
	}),
	sessionRow(2, { traceCount: 1, pageViews: 0, browserName: "" }),
]

export const FIXTURE_SESSION_FACETS = {
	service: [
		{ name: "web", count: 40 },
		{ name: "checkout", count: 12 },
	],
	browser: [
		{ name: "Chrome", count: 30 },
		{ name: "Safari", count: 22 },
	],
	device: [
		{ name: "desktop", count: 41 },
		{ name: "mobile", count: 11 },
	],
	errorCount: 3,
}

export const sessionsProps = (search = ""): NativePageProps => ({ context: testContext("/sessions", search) })

/** A read's answer: rows, a failure, or never (still loading). */
export type SessionsAnswer<A> = Readonly<{ value: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(given: SessionsAnswer<A>): Effect.Effect<A, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type SessionsFixtureAnswers = Readonly<{
	list?: SessionsAnswer<ReadonlyArray<FixtureSessionRow>>
	facets?: SessionsAnswer<typeof FIXTURE_SESSION_FACETS>
}>

/** Every read the page makes, answered from `answers` at the fixture clock; requests dropped. */
export const localSessionsFixtureLayer = (answers: SessionsFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ListLocalSessions.toLayer(Effect.succeed(() => answer(answers.list ?? { value: FIXTURE_SESSIONS }))),
		ReadLocalSessionFacets.toLayer(
			Effect.succeed(() => answer(answers.facets ?? { value: FIXTURE_SESSION_FACETS })),
		),
		RefreshSessions.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RequestPresence.toLayer(() => Effect.void),
		RootRequests.silent,
	)
