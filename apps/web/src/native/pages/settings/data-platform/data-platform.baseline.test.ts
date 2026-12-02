// Baselines: the Foldkit /settings Data platform tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { Message: DataPlatformMessage } = await import("../../../../page/settings/data-platform/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, BASELINE_NOW, entered, pageHtml, sessionAnswered, steps } =
	await import("../page/baseline-support")
const fx = await import("./fixture-data-platform")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const dp = (message: typeof DataPlatformMessage.Type) => Message.GotDataPlatformMessage({ message })
const fail = () => Result.fail(toLoadFailure(new Error("The API is down")))

const at = () =>
	steps(entered({ tab: "data-platform" }), [
		Message.ReadClock({ nowMs: BASELINE_NOW }),
		sessionAnswered({ grants: ADMIN }),
		Message.CompletedFetchCustomer({ result: Result.succeed(fx.byocCustomer()) }),
	])

const SETTINGS = (options: Parameters<typeof fx.clickHouseSettings>[0] = {}) =>
	dp(DataPlatformMessage.CompletedFetchSettings({ result: Result.succeed(fx.clickHouseSettings(options)) }))
const DIFF = (inSync = false) =>
	dp(DataPlatformMessage.CompletedFetchDiff({ result: Result.succeed(fx.schemaDiff(inSync)) }))
const STATUS = (options: Parameters<typeof fx.applyStatus>[0] = {}) =>
	dp(
		DataPlatformMessage.CompletedFetchApplyStatus({
			sequence: 1,
			result: Result.succeed(fx.applyStatus(options)),
		}),
	)
const USAGE = dp(DataPlatformMessage.CompletedFetchUsage({ result: Result.succeed(fx.usageTotals()) }))

const connected = steps(at(), [SETTINGS(), DIFF(), STATUS(), USAGE])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at()],
	["failed", steps(at(), [dp(DataPlatformMessage.CompletedFetchSettings({ result: fail() }))])],
	["not-connected", steps(at(), [SETTINGS({ configured: false }), USAGE])],
	["connected", connected],
	["connection-error", steps(at(), [SETTINGS({ failing: true }), DIFF(), STATUS(), USAGE])],
	["in-sync", steps(at(), [SETTINGS(), DIFF(true), STATUS(), USAGE])],
	["drift-collapsed", steps(connected, [dp(DataPlatformMessage.ToggledDrift({ name: "traces" }))])],
	["up-to-date-shown", steps(connected, [dp(DataPlatformMessage.ToggledUpToDate())])],
	[
		"edited",
		steps(connected, [dp(DataPlatformMessage.ChangedConnection({ field: "url", value: "not a url" }))]),
	],
	[
		"saving",
		steps(connected, [
			dp(DataPlatformMessage.ChangedPassword({ value: "hunter2" })),
			dp(DataPlatformMessage.ClickedSave()),
		]),
	],
	["disconnect-open", steps(connected, [dp(DataPlatformMessage.ClickedDisconnect())])],
	["apply-open", steps(connected, [dp(DataPlatformMessage.ClickedReviewApply())])],
	["applying", steps(at(), [SETTINGS(), DIFF(), STATUS({ status: "running" }), USAGE])],
	["apply-failed", steps(at(), [SETTINGS(), DIFF(), STATUS({ status: "failed", skipped: true }), USAGE])],
	["skipped", steps(at(), [SETTINGS(), DIFF(), STATUS({ skipped: true }), USAGE])],
	[
		"reads-failed",
		steps(at(), [
			SETTINGS(),
			dp(DataPlatformMessage.CompletedFetchDiff({ result: fail() })),
			STATUS(),
			dp(DataPlatformMessage.CompletedFetchUsage({ result: fail() })),
		]),
	],
]

describe("Foldkit /settings Data platform baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
