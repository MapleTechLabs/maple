// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's test helpers: the page headless and drawn, over fixture answers. */
import { GithubPrReviewSettingsResponse, type GithubIntegrationStatus } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Component } from "effect/ui"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { ORG } from "../fixture-data"
import { TrackCodeReview } from "../kit/Opportunity"
import { ENTRY_MODEL, type SettingsModel } from "./def"
import { settingsFixtureProps } from "./fixtures"
import { SettingsPageNoDeps } from "./SettingsPage"
import { REPO_CONFIG, STATUS } from "./states"

export const run = <A, E>(steps: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
export const text = (value: string) => Locator.text(value, { exact: false })
export const role = HtmlLocator.role

/** Settings with a model and default rules, as the Foldkit tests read them. */
export const SAVED = Schema.decodeSync(GithubPrReviewSettingsResponse)({
	settings: {
		model: "openai/gpt-6-luna",
		defaults: { instructions: "Check OrgId.", dailyLimit: 40 },
	},
})

export type Given = Readonly<{
	model?: Partial<SettingsModel> | undefined
	grants?: ReadonlyArray<Policy.Permission> | undefined
	status?: GithubIntegrationStatus | undefined
	settings?: GithubPrReviewSettingsResponse | undefined
	aiCardGate?: "trial" | "no_plan" | undefined
	/** Leaves the product events the status read asked for pending, to check them. */
	keepTracks?: boolean | undefined
}>

const TRACK = "codeReview/Track"

/** Settles the product events in flight: they answer nothing and would block the next step. */
export const settleTracks = <
	S extends {
		readonly pending: ReadonlyArray<{ readonly command: { readonly name: string } }>
		resolve: (target: typeof TrackCodeReview, message: typeof Component.noop) => void
	},
>(
	s: S,
) =>
	Arr.forEach(
		Arr.filter(s.pending, (entry) => entry.command.name === TRACK),
		() => s.resolve(TrackCodeReview, Component.noop),
	)

/** The page headless, every read answered. */
export const story = (options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(SettingsPageNoDeps, settingsFixtureProps(ORG, options.aiCardGate))
		s.given({ ...ENTRY_MODEL, ...options.model }, {})
		s.loaded("settings", options.settings ?? SAVED)
		s.loaded("github", options.status ?? STATUS)
		s.loaded("grants", options.grants ?? null)
		if (options.model?.configuring !== undefined && options.model.configuring !== null)
			s.loaded("repoConfig", REPO_CONFIG)
		if (options.keepTracks !== true) settleTracks(s)
		return s
	})

/** The page drawn, every read answered. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(SettingsPageNoDeps, settingsFixtureProps(ORG, options.aiCardGate))
		s.given({ ...ENTRY_MODEL, ...options.model }, {})
		s.loaded("settings", options.settings ?? SAVED)
		s.loaded("github", options.status ?? STATUS)
		s.loaded("grants", options.grants ?? null)
		if (options.model?.configuring !== undefined && options.model.configuring !== null)
			s.loaded("repoConfig", REPO_CONFIG)
		if (options.keepTracks !== true) settleTracks(s)
		return s
	})

/** The args of the pending command named `name`, in the order they were asked for. */
export const argsOf = (
	s: {
		readonly pending: ReadonlyArray<{
			readonly command: { readonly name: string; readonly args: unknown }
		}>
	},
	name: string,
) =>
	Arr.map(
		Arr.filter(s.pending, (entry) => entry.command.name === name),
		(entry) => entry.command.args,
	)
