// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/settings`: the review model, the default rules, and which repositories get reviews. */
import { Component } from "@effect/ui"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { GetPrReviewConfig, GetPrReviewSettings } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { breadcrumbsOf } from "../kit/Layout"
import { settingsCommandLayers } from "./commands"
import { ENTRY_MODEL, SettingsDef } from "./def"
import { settingsUpdate } from "./update"
import { settingsView } from "./view"

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const settingsImpl: Parameters<typeof SettingsDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: settingsUpdate,
	subscriptions: () => [reportBreadcrumbs(breadcrumbsOf("settings"))],
	view: (h, model) => settingsView(h, model, h.queries, h.props.context.aiCardGate),
}

export const SettingsPageNoDeps = SettingsDef.make(settingsImpl)

export const SettingsPage = SettingsPageNoDeps.pipe(
	Component.provide([
		GetPrReviewSettings.layer,
		GithubStatus.layer,
		GetPrReviewConfig.layer,
		ReadSessionGrants.layer,
		...settingsCommandLayers,
		...appRequestsLayer,
	]),
)
