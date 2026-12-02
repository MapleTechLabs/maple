// Baselines: the Foldkit /settings Retention tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { Message: RetentionMessage } = await import("../../../../page/settings/retention/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, MEMBER, BASELINE_NOW, pageHtml, settled, steps } = await import("../page/baseline-support")
const { retentionPolicy, retentionSources } = await import("./fixture-retention")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const retention = (message: typeof RetentionMessage.Type) => Message.GotRetentionMessage({ message })

const POLICY = (options: Parameters<typeof retentionPolicy>[0] = {}) =>
	retention(RetentionMessage.CompletedFetchPolicy({ result: Result.succeed(retentionPolicy(options)) }))
const SOURCES = retention(
	RetentionMessage.CompletedFetchSources({ result: Result.succeed(retentionSources()) }),
)

const at = (grants = ADMIN) => settled({ tab: "retention" }, { grants })
const loaded = steps(at(), [POLICY(), SOURCES])
const picked = (value: string) =>
	steps(loaded, [
		retention(RetentionMessage.ChangedPeriod({ signal: "logs", value })),
		retention(RetentionMessage.ReadClock({ nowMs: BASELINE_NOW })),
	])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at()],
	[
		"failed",
		steps(at(), [
			retention(
				RetentionMessage.CompletedFetchPolicy({
					result: Result.fail(toLoadFailure(new Error("The API is down"))),
				}),
			),
		]),
	],
	["loaded", loaded],
	["names-loading", steps(at(), [POLICY()])],
	["no-sources", steps(at(), [POLICY({ hasSource: false }), SOURCES])],
	["longer", picked("90")],
	["shorter", picked("7")],
	["saving", steps(picked("90"), [retention(RetentionMessage.ClickedSave())])],
	["set-logs", steps(at(), [POLICY({ logs: 60 }), SOURCES])],
	["own-warehouse", steps(at(), [POLICY({ storage: "own_warehouse" }), SOURCES])],
	["member", steps(at(MEMBER), [POLICY(), SOURCES])],
]

describe("Foldkit /settings Retention baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
