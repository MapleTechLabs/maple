// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/log-<state>.html`, written while both pages rendered the same markup).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { encodeLogKey } from "@maple/views/lib/log-key"
import { FIXTURE_ERROR_LOG } from "@maple/views/logs/fixtures"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { beforeAll, describe, expect, it } from "vitest"
import { type FixtureLog, logPageFixtureLayer, logPageFixtureProps } from "./fixtures"
import { LogPageNoDeps } from "./LogPage"

const html = (logId: string, log: FixtureLog, panels: "answered" | "never" = "answered") =>
	componentHtml(LogPageNoDeps, logPageFixtureProps(logId), logPageFixtureLayer(log, panels))

const LOG_ID = encodeLogKey(FIXTURE_ERROR_LOG)

// Highlighted JSON is drawn once the highlighter loaded, as the baselines were.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("log page parity", () => {
	it("draws a link it cannot read", async () => {
		await expect(await html("garbage", null)).toMatchFileSnapshot("__parity__/log-invalid-link.html")
	})

	it("draws the page while the log loads", async () => {
		await expect(await html(LOG_ID, null)).toMatchFileSnapshot("__parity__/log-loading.html")
	})

	it("draws a failed load", async () => {
		await expect(
			await html(LOG_ID, Effect.fail(toLoadFailure(new Error("The warehouse is unreachable")))),
		).toMatchFileSnapshot("__parity__/log-failed.html")
	})

	it("draws a log that aged out", async () => {
		await expect(await html(LOG_ID, Effect.succeed(null))).toMatchFileSnapshot(
			"__parity__/log-not-found.html",
		)
	})

	it("draws the log with its panels answered", async () => {
		await expect(await html(LOG_ID, Effect.succeed(FIXTURE_ERROR_LOG))).toMatchFileSnapshot(
			"__parity__/log-loaded-panels.html",
		)
	})
	it("draws the log with its panels loading", async () => {
		await expect(await html(LOG_ID, Effect.succeed(FIXTURE_ERROR_LOG), "never")).toMatchFileSnapshot(
			"__parity__/log-loaded.html",
		)
	})
})
