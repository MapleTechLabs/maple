// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { encodeLogKey } from "@maple/views/lib/log-key"
import { FIXTURE_ERROR_LOG, FIXTURE_EVENT_LOG } from "@maple/views/logs/fixtures"
import { Effect, String as Str } from "effect"
import { defineNativePage } from "../../island"
import { logPageSpec } from "../../pages/logs/log"
import { type FixtureLog, logPageIslandFixtureLayer } from "../../pages/logs/fixtures"
import { LogPageNoDeps } from "../../pages/logs/LogPage"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/log?item=<state>&data=worst`: one log's page (Effect UI) inside the real shell, over fixtures.

const ITEMS = ["loaded", "event", "loading", "failed", "not-found", "invalid-link"] as const
type Item = (typeof ITEMS)[number]

/** The longest single line a body can carry, for the worst case. */
const WORST_BODY = `PaymentGatewayTimeoutError: upstream ${Str.repeat(4)("payments-eu-central-1.internal.example.com:8443/v2/charges/authorize?")}`

const logOf = (item: Item, data: LabData): FixtureLog => {
	switch (item) {
		case "loaded":
		case "invalid-link":
			return Effect.succeed(
				data === "worst" ? { ...FIXTURE_ERROR_LOG, body: WORST_BODY } : FIXTURE_ERROR_LOG,
			)
		case "event":
			// An OTel event: its name, a delayed observed time and attributes its SDK dropped.
			return Effect.succeed(FIXTURE_EVENT_LOG)
		case "loading":
			return null
		case "failed":
			return Effect.fail(toLoadFailure(new Error("The warehouse is unreachable")))
		case "not-found":
			return Effect.succeed(null)
	}
}

const logId = (item: Item) =>
	item === "invalid-link"
		? "not-a-log-key"
		: encodeLogKey(item === "event" ? FIXTURE_EVENT_LOG : FIXTURE_ERROR_LOG)

export const lab = nativeShellLab("Log", {
	path: "/lab/log",
	items: ITEMS,
	route: AppRoute.Log({ logId: encodeLogKey(FIXTURE_ERROR_LOG) }),
	orgId: "org_lab_log",
	page: (item, data) =>
		defineNativePage(
			"Log",
			LogPageNoDeps.pipe(Component.provide([...logPageIslandFixtureLayer(logOf(item, data))])),
			{ ...logPageSpec, props: (_route, envelope) => ({ logId: logId(item), ...envelope }) },
		),
})
