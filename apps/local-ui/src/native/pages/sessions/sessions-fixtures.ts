/** Session rows and facets for the Local sessions page's tests and baselines. */
import { DateTime } from "effect"
import { TEST_NOW_MS } from "../../testing/context"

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

const ago = (ms: number) => DateTime.makeUnsafe(TEST_NOW_MS - ms)

export const sessionRow = (index: number, overrides: Partial<FixtureSessionRow> = {}): FixtureSessionRow => ({
	sessionId: `sess-${index}-4f1c2a9b`,
	startTime: ago(60_000 * (index + 1)),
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
