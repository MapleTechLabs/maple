/** Local's root facts for page tests and parity: one `NativeContext` per test. */
import type { PresenceState } from "@maple/views/data/signal-presence"
import type { NativeContext, NativePageProps } from "../context"

/** The fixtures' clock: 2026-10-01 12:00:30 UTC. */
export const TEST_NOW_MS = 1790856030000

const PRESENT: PresenceState = { status: "present", lastSeenMs: TEST_NOW_MS - 3_600_000 }

/** Local at `path?search`, every signal present, last seen an hour before the clock. */
export const testContext = (
	path: string,
	search = "",
	overrides: Partial<NativeContext> = {},
): NativeContext => ({
	env: { apiBase: "", port: "4318", otlpEndpoint: "http://127.0.0.1:4318", isHosted: false },
	location: { path, search },
	rememberedRange: "1h",
	timeFormat: { locale: "en-US", timeZone: "UTC" },
	canGoBack: false,
	presence: { traces: PRESENT, logs: PRESENT, metrics: PRESENT, sessions: PRESENT },
	presenceNowMs: TEST_NOW_MS,
	clockMs: TEST_NOW_MS,
	lastIngestAtMs: null,
	...overrides,
})

export const testProps = (context: NativeContext): NativePageProps => ({ context })
