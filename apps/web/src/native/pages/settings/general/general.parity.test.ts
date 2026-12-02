// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`general.baseline.test.ts`).
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as Draft from "../../../../page/settings/kit/draft"
import type { SettingsSearch } from "../../../../route/search"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import { ACME_ORG } from "./fixtures"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const FAILURE = toLoadFailure(new Error("The API is down"))

const LOADED: SettingsAnswers = {
	session: Effect.succeed(sessionOf(ADMIN)),
	org: Effect.succeed(ACME_ORG),
	admins: Effect.succeed({ count: 2, firstAdminName: "Ada Lovelace" }),
}
const AS_MEMBER: SettingsAnswers = { ...LOADED, session: Effect.succeed(sessionOf(MEMBER)) }
const RENAMED = Draft.setDraft(Draft.emptyDraft<string>(), "Acme Retail")

type Case = readonly [string, SettingsAnswers, SettingsSeeds, typeof SettingsSearch.Type]

const STATES: ReadonlyArray<Case> = [
	["loading", { session: null }, {}, {}],
	["org-loading", { ...LOADED, org: null, admins: null }, {}, {}],
	["admin", LOADED, {}, {}],
	["member", AS_MEMBER, {}, {}],
	["last-admin", { ...LOADED, admins: Effect.succeed({ count: 1, firstAdminName: null }) }, {}, {}],
	["no-org", { ...LOADED, org: Effect.succeed(null) }, {}, {}],
	["org-failed", { ...LOADED, org: Effect.fail(FAILURE), admins: null }, {}, {}],
	["with-logo", { ...LOADED, org: Effect.succeed({ ...ACME_ORG, hasImage: true }) }, {}, {}],
	["dirty", LOADED, { general: { name: RENAMED } }, {}],
	["saving", LOADED, { general: { name: Draft.submit(RENAMED, "Acme Shop"), isSavingName: true } }, {}],
	["dragging", LOADED, { general: { isDragging: true } }, {}],
	["uploading", LOADED, { general: { isSavingLogo: true } }, {}],
	["leave-open", LOADED, { general: { isLeaveOpen: true } }, {}],
	["delete-open", LOADED, { general: { isDeleteOpen: true, confirmText: "Acme" } }, {}],
	["delete-typed", LOADED, { general: { isDeleteOpen: true, confirmText: "Acme Shop" } }, {}],
	["role-unknown", { ...LOADED, session: Effect.fail(FAILURE), admins: null }, {}, {}],
	["denied-audit-log", AS_MEMBER, { page: { deniedTab: "audit-log" } }, {}],
	[
		"locked-data-platform",
		{ ...LOADED, customer: Effect.succeed(new BillingCustomer({ id: "org_parity", subscriptions: [] })) },
		{},
		{ tab: "data-platform" },
	],
]

describe("/settings General parity", () => {
	it.each(STATES)("%s", async (name, answers, seeds, search) => {
		await expect(
			await componentHtml(
				seededSettingsPage(seeds),
				settingsFixtureProps(search),
				settingsFixtureLayer(answers),
			),
		).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
