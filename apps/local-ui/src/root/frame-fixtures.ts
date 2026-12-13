/**
 * The frame states Local's root draws, as plain facts: where the app is, the viewport, the
 * sidebar and what the server probe last said. The frame's parity test renders each one.
 */
import { Number as Num, Option } from "effect"
import type { LocalEnv } from "../env"
import type { ServerState } from "../server/state"

/** The fixtures' clock: 2026-10-01 12:00:30 UTC. */
export const FRAME_NOW_MS = 1790856030000

export const FRAME_ENV: LocalEnv = {
	apiBase: "",
	port: "4318",
	otlpEndpoint: "http://127.0.0.1:4318",
	isHosted: false,
}

export type FrameState = Readonly<{
	name: string
	/** The fragment without its `#`. */
	hash: string
	env: LocalEnv
	isMobile: boolean
	isSidebarOpen: boolean
	isSidebarOpenMobile: boolean
	server: Option.Option<ServerState>
	hasIngested: boolean
	/** Results were on screen, so a gone server keeps the views under the notice. */
	hasCache: boolean
}>

const server = (overrides: Partial<ServerState> = {}): Option.Option<ServerState> =>
	Option.some({
		reachability: "connected",
		misses: 0,
		lastIngestAtMs: Num.subtract(FRAME_NOW_MS, 20_000),
		legacy: false,
		rejection: null,
		checkedAtMs: FRAME_NOW_MS,
		hasConnected: true,
		...overrides,
	})

const base: FrameState = {
	name: "",
	hash: "/traces?range=6h&service=checkout",
	env: FRAME_ENV,
	isMobile: false,
	isSidebarOpen: true,
	isSidebarOpenMobile: false,
	server: server(),
	hasIngested: true,
	hasCache: false,
}

export const FRAME_STATES: ReadonlyArray<FrameState> = [
	{ ...base, name: "connected" },
	{
		...base,
		name: "collapsed-detail",
		hash: "/services/checkout?range=1h",
		isSidebarOpen: false,
		server: server({ lastIngestAtMs: Num.subtract(FRAME_NOW_MS, Num.multiply(5, 60_000)) }),
	},
	{ ...base, name: "connecting", hash: "/logs", server: Option.none(), hasIngested: false },
	{
		...base,
		name: "waiting",
		hash: "/errors",
		server: server({ lastIngestAtMs: null }),
		hasIngested: false,
	},
	{ ...base, name: "busy", hash: "/metrics", server: server({ reachability: "busy" }) },
	{ ...base, name: "mobile", isMobile: true },
	{ ...base, name: "mobile-sheet-open", hash: "/sessions", isMobile: true, isSidebarOpenMobile: true },
	{
		...base,
		name: "disconnected",
		server: server({ reachability: "refused", misses: 2 }),
	},
	{
		...base,
		name: "disconnected-hosted",
		env: { ...FRAME_ENV, port: "4400", otlpEndpoint: "http://127.0.0.1:4400", isHosted: true },
		server: server({ reachability: "refused", misses: 3, hasConnected: false }),
		hasIngested: false,
	},
	{
		...base,
		name: "stale",
		server: server({ reachability: "refused", misses: 2 }),
		hasCache: true,
	},
	{
		...base,
		name: "rejected",
		server: server({
			reachability: "rejected",
			rejection: { status: 403, detail: "browser origin not allowed: http://localhost:5173" },
		}),
	},
	{
		...base,
		name: "server-error",
		server: server({ reachability: "failing", rejection: { status: 500, detail: "chDB crashed" } }),
	},
]
