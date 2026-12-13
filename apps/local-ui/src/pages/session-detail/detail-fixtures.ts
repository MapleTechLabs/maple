// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One session's detail, transcript and traces for the Local session page's tests and baselines. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, DateTime, Effect, Layer } from "effect"
import type { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { GoBack, RootRequests, RefetchedInPlace } from "../../requests"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import {
	ReadLocalSession,
	ReadLocalSessionTraces,
	ReadLocalSessionTranscript,
	RefreshSessionDetail,
} from "./def"

const at = (agoMs: number) => DateTime.makeUnsafe(Num.subtract(TEST_NOW_MS, agoMs))

export const SESSION_ID = "sess-7f3a91c2d4e5"

export const FIXTURE_DETAIL = {
	sessionId: SESSION_ID,
	startTime: at(300_000),
	durationMs: 240_000,
	status: "ended",
	lastActivityAt: at(60_000),
	userId: "u_42",
	userName: "Ada Lovelace",
	userEmail: "ada@example.com",
	urlInitial: "https://shop.example.com/cart?step=1",
	userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15",
	browserName: "Safari",
	osName: "macOS",
	deviceType: "desktop",
	serviceName: "web",
	pageViews: 4,
	clickCount: 17,
	errorCount: 2,
	traceIds: ["0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331b7ad6b7169203331"],
}

export const ACTIVE_DETAIL = {
	...FIXTURE_DETAIL,
	status: "active",
	durationMs: null,
	lastActivityAt: at(4_000),
	errorCount: 0,
	traceIds: [],
}

const event = (seq: number, agoMs: number, overrides: Partial<typeof BLANK_EVENT>) => ({
	...BLANK_EVENT,
	timestamp: at(agoMs),
	seq,
	...overrides,
})

const BLANK_EVENT = {
	timestamp: at(0),
	seq: 0,
	type: "",
	url: "",
	level: "",
	message: "",
	targetSelector: "",
	targetText: "",
	netMethod: "",
	netUrl: "",
	netStatus: 0,
	netDurationMs: 0,
	errorStack: "",
}

export const FIXTURE_TRANSCRIPT = [
	event(1, 299_600, { type: "navigation", url: "https://shop.example.com/cart?step=1" }),
	event(2, 290_000, { type: "click", targetText: "Checkout", targetSelector: "button#checkout" }),
	event(3, 285_000, { type: "input", targetSelector: "input[name=card]" }),
	event(4, 280_000, {
		type: "network",
		netMethod: "POST",
		netUrl: "/api/pay",
		netStatus: 502,
		netDurationMs: 812.4,
	}),
	event(5, 279_000, { type: "console", level: "error", message: "Payment failed: upstream 502" }),
	event(6, 278_000, {
		type: "error",
		message: "TypeError: x is undefined",
		errorStack: "at pay (app.js:12:3)",
	}),
	event(7, 200_000, { type: "custom", message: "feature flag read" }),
]

export const FIXTURE_TRACES = [
	{
		traceId: "0af7651916cd43dd8448eb211c80319c",
		durationMs: 812.4,
		rootSpanName: "POST /api/pay",
		rootServiceName: "checkout",
		spanCount: 14,
		hasError: 1,
	},
	{
		traceId: "b7ad6b7169203331b7ad6b7169203331",
		durationMs: 45,
		rootSpanName: "",
		rootServiceName: "",
		spanCount: 1,
		hasError: 0,
	},
]

export const detailProps = (sessionId = SESSION_ID): NativePageProps => ({
	context: testContext(`/sessions/${sessionId}`),
})

/** A read's answer: a value, a failure, or never (still loading). */
export type DetailAnswer<A> = Readonly<{ value: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(given: DetailAnswer<A>): Effect.Effect<A, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type DetailFixtureAnswers = Readonly<{
	detail?: DetailAnswer<typeof FIXTURE_DETAIL | typeof ACTIVE_DETAIL | null>
	transcript?: DetailAnswer<typeof FIXTURE_TRANSCRIPT>
	traces?: DetailAnswer<typeof FIXTURE_TRACES>
}>

/** Every read the page makes, answered from `answers` at the fixture clock; requests dropped. */
export const localSessionDetailFixtureLayer = (answers: DetailFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ReadLocalSession.toLayer(Effect.succeed(() => answer(answers.detail ?? { value: FIXTURE_DETAIL }))),
		ReadLocalSessionTranscript.toLayer(
			Effect.succeed(() => answer(answers.transcript ?? { value: FIXTURE_TRANSCRIPT })),
		),
		ReadLocalSessionTraces.toLayer(
			Effect.succeed(() => answer(answers.traces ?? { value: FIXTURE_TRACES })),
		),
		RefreshSessionDetail.toLayer(() => Effect.void),
		GoBack.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RootRequests.silent,
	)
