// Baselines: the Foldkit /settings Setup health tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { Message: SetupMessage } = await import("../../../../page/settings/setup-health/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, pageHtml, settled, steps } = await import("../page/baseline-support")
const { setupAudit } = await import("./fixture-setup")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const setup = (message: typeof SetupMessage.Type) => Message.GotSetupHealthMessage({ message })
const AUDIT = (options: Parameters<typeof setupAudit>[0] = {}) =>
	setup(SetupMessage.CompletedFetchAudit({ result: Result.succeed(setupAudit(options)) }))

const at = settled({ tab: "setup-health" }, { grants: ADMIN })
const loaded = steps(at, [AUDIT()])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at],
	[
		"failed",
		steps(at, [
			setup(
				SetupMessage.CompletedFetchAudit({
					result: Result.fail(toLoadFailure(new Error("The API is down"))),
				}),
			),
		]),
	],
	["loaded", loaded],
	["passing-open", steps(loaded, [setup(SetupMessage.ToggledPassing())])],
	["rerunning", steps(loaded, [setup(SetupMessage.ClickedRerun())])],
	["clean", steps(at, [AUDIT({ isClean: true })])],
	["no-data", steps(at, [AUDIT({ dataStatus: "no_data", telemetryChecks: false })])],
]

describe("Foldkit /settings Setup health baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
