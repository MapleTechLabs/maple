// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`domains.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import { fixtureDomains } from "./fixture-domains"

const ADMIN = Policy.grantsOf(["org:admin"])
const ACME = { id: "org_parity", name: "Acme", hasImage: false, region: "us" as const }

const with_ = (extra: SettingsAnswers): SettingsAnswers => ({
	session: Effect.succeed(sessionOf(ADMIN)),
	org: Effect.succeed(ACME),
	domains: Effect.succeed(fixtureDomains()),
	...extra,
})
const LOADED = with_({})
const verifying = (step: "email" | "code", email: string): SettingsSeeds => ({
	domains: {
		verifying: { id: "dom_staging", name: "staging.acme.dev", step, email },
		emailDraft: step === "email" ? email : "ops@staging.acme.dev",
	},
})

type Case = readonly [string, SettingsAnswers, SettingsSeeds]

const STATES: ReadonlyArray<Case> = [
	["loading", with_({ org: null, domains: null }), {}],
	["no-org", with_({ org: Effect.succeed(null), domains: null }), {}],
	["org-loading", with_({ domains: null }), {}],
	["failed", with_({ domains: Effect.fail(toLoadFailure(new Error("down"))) }), {}],
	["empty", with_({ domains: Effect.succeed([]) }), {}],
	["loaded", LOADED, {}],
	["saving-enrollment", LOADED, { domains: { savingEnrollment: ["dom_acme"] } }],
	["add-open", LOADED, { page: { isDomainsAddOpen: true } }],
	["add-typed", LOADED, { page: { isDomainsAddOpen: true }, domains: { domainDraft: "Ops@Acme.io" } }],
	["verify-email", LOADED, verifying("email", "")],
	["verify-email-wrong", LOADED, verifying("email", "me@gmail.com")],
	["verify-code", LOADED, verifying("code", "ops@staging.acme.dev")],
	[
		"remove-open",
		LOADED,
		{ domains: { removing: { id: "dom_acme", name: "acme.com" }, isRemoveOpen: true } },
	],
]

describe("/settings Domains parity", () => {
	it.each(STATES)("%s", async (name, answers, seeds) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ ...seeds, page: { nowMs: SETTINGS_NOW, ...seeds.page } }),
				settingsFixtureProps({ tab: "domains" }),
				settingsFixtureLayer(answers),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
