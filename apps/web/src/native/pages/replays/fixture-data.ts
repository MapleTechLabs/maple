// The replays pages' fixture data: a day of a shop's sessions, and one session's recording.
import type { SessionRow } from "../../../page/replays/kit/session-row"
import type { EventRow, Manifest, ReplayDetail } from "../../../page/replays/detail/model"
import type { ReplaysFacets } from "../../../page/replays/list/model"

export const LIST_WINDOW = { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" }
export const LIST_NOW = Date.parse("2026-10-01T12:00:00Z")
export const DETAIL_NOW = Date.parse("2026-10-01T11:30:00Z")

export const sessionRow = (sessionId: string, userName = ""): SessionRow => ({
	sessionId,
	startTime: "2026-10-01 11:00:00",
	durationMs: 60_000,
	status: "ended",
	lastActivityAt: "2026-10-01 11:01:00",
	userId: null,
	userName,
	userEmail: "",
	groupId: "",
	groupName: "",
	urlInitial: "https://shop.acme.test/cart",
	browserName: "Chrome",
	osName: "macOS",
	deviceType: "desktop",
	country: "US",
	serviceName: "storefront",
	pageViews: 2,
	clickCount: 3,
	errorCount: 0,
	traceCount: 0,
	recorded: "true",
	tags: ["engaged"],
})

export const FACETS: ReplaysFacets = {
	services: [{ name: "storefront", count: 2 }],
	browsers: [{ name: "Chrome", count: 2 }],
	countries: [{ name: "US", count: 2 }],
	devices: [{ name: "desktop", count: 2 }],
	groups: [],
	pages: [],
	tags: [{ name: "engaged", count: 2 }],
	errorCount: 1,
	totalSessions: 2,
	liveSessions: 0,
	durationBuckets: [],
	durationP50: 30_000,
	durationP95: 90_000,
}

export const SESSION_ID = "a11ce5e55100c0ffee00000000000001"

export const REPLAY_SESSION: ReplayDetail = {
	sessionId: SESSION_ID,
	startTime: "2026-10-01 11:18:00",
	durationMs: 240_000,
	status: "ended",
	lastActivityAt: "2026-10-01 11:22:00",
	userId: "user_maria",
	userName: "Maria Garcia",
	userEmail: "maria@example.test",
	groupId: "",
	groupName: "",
	visitorId: "",
	utmSource: "",
	entryPath: "/",
	urlInitial: "https://shop.acme.test/",
	browserName: "Chrome",
	osName: "macOS",
	deviceType: "desktop",
	country: "US",
	serviceName: "storefront",
	pageViews: 4,
	clickCount: 11,
	errorCount: 1,
	visitorIsNew: false,
	userTraits: "{}",
	referrerHost: "",
	utmMedium: "",
	utmCampaign: "",
	exitPath: "/checkout",
	userAgent: "",
	traceIds: [],
	resourceAttributes: "{}",
	activeTimeMs: null,
	idleTimeMs: null,
}

const chunk = (seq: number, isCheckpoint: boolean) => ({
	chunk_seq: seq,
	timestamp: `2026-10-01T11:18:0${seq}.000Z`,
	duration_ms: 1000,
	event_count: 2,
	byte_size: 1000,
	is_checkpoint: isCheckpoint,
})

export const MANIFEST: Manifest = {
	chunks: [chunk(0, true), chunk(1, false)],
	maxBytesPerRequest: 6_000_000,
	maxChunksPerRequest: 16,
}

const event = (type: string, message: string): EventRow => ({
	timestamp: "2026-10-01 11:18:01",
	type,
	url: "",
	traceId: null,
	level: "",
	message,
	targetSelector: "",
	targetText: "",
	netMethod: "",
	netUrl: "",
	netStatus: 0,
	netDurationMs: 0,
	errorStack: "",
})

export const TRANSCRIPT: ReadonlyArray<EventRow> = [
	event("custom", "add_to_cart"),
	// Mobile SDKs send no URL on a screen view, only the screen name.
	event("navigation", "Saved Chats"),
	event("error", "PaymentError: declined"),
]

export const SEED_ROWS = [
	{
		chunk_seq: 0,
		events: [
			{ type: 4, timestamp: 1, data: { width: 1280, height: 720, href: "https://shop.acme.test/" } },
		],
	},
	{ chunk_seq: 1, events: [{ type: 2, timestamp: 2, data: {} }] },
]
