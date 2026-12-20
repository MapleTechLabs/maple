// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../session/session", () => ({
	markActivity: vi.fn(),
	noteNavigation: vi.fn(),
}))
const postSessionEventParts = vi.fn(
	async (_config: unknown, rows: ReadonlyArray<Record<string, unknown>>, _keepalive?: boolean) => [
		{ outcome: "accepted", rows },
	],
)
vi.mock("../platform/transport", () => ({ postSessionEventParts }))

const { track } = await import("./track")
const { resetSinkForTests, startEventSink } = await import("./events-sink")
const { configurePrivacy, resetConsentForTests, setConsent } = await import("../identity/consent")
const { markActivity } = await import("../session/session")

const CONFIG = {
	endpoint: "https://ingest.test",
	ingestKey: "k",
	sdk: "maple-test/0.0.0",
	maskAllInputs: false,
	maskAllText: false,
}

/** Rows the sink actually POSTed, flattened across batches. */
async function flushedRows(sessionId: string): Promise<Array<Record<string, unknown>>> {
	const sink = startEventSink(CONFIG, sessionId)
	await sink.flush()
	return postSessionEventParts.mock.calls.flatMap(([, rows]) => rows)
}

describe("track", () => {
	beforeEach(() => {
		resetSinkForTests()
		resetConsentForTests()
		vi.mocked(markActivity).mockReset()
		postSessionEventParts.mockClear()
	})

	it("survives a circular prop instead of throwing into the caller", async () => {
		startEventSink(CONFIG, "sess-5")
		interface CircularProps extends Record<string, unknown> {
			self?: CircularProps
		}
		const circular: CircularProps = { name: "loop" }
		circular.self = circular

		expect(() => track("cyclic", { circular, ok: "yes" })).not.toThrow()
		const rows = await flushedRows("sess-5")
		expect(rows[0]?.attributes).toEqual({ ok: "yes" })
	})

	it("drops an invalid Date property instead of throwing", async () => {
		startEventSink(CONFIG, "sess-invalid-date")
		expect(() => track("invalid-date", { when: new Date(Number.NaN), ok: "yes" })).not.toThrow()

		const rows = await flushedRows("sess-invalid-date")
		expect(rows[0]?.attributes).toEqual({ ok: "yes" })
	})

	it("does not queue pre-consent events for a later grant", async () => {
		configurePrivacy({ requireConsent: true })
		track("before-consent", { secret: "never-upload" })
		setConsent(true)

		const rows = await flushedRows("sess-consented")
		expect(rows).toHaveLength(0)
	})
})
