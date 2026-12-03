// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Vercel card's configure dialog: connecting step by step, a new token, and Configure's saves.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { VercelDiscoverResponse, VercelSettingsRequest } from "@maple/domain/http"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { ABSENT } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { VercelCardMessage as Msg } from "./vercel"
import { seededVercelCard, vercelProps } from "./vercel-fixtures"
import { ConnectVercel, DiscoverVercel, SaveVercelSettings } from "./vercel-model"
import {
	MANY_PICKABLE,
	PICKABLE,
	team,
	TEAMS,
	type VercelCase,
	VERCEL_CONNECTED,
	VERCEL_STATES,
} from "./vercel-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const TOKEN = "vcp_0123456789abcdef"

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const caseOf = (name: string): VercelCase =>
	Arr.findFirst(VERCEL_STATES, ([state]) => state === name).pipe((found) =>
		found._tag === "Some" ? found.value[1] : {},
	)

const story = (c: VercelCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededVercelCard(c), vercelProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		return s
	})

const given = (c: VercelCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededVercelCard(c), vercelProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		return s
	})

const discovered = (teams: VercelDiscoverResponse["teams"], projects: VercelDiscoverResponse["projects"]) =>
	new VercelDiscoverResponse({ teams, projects })

const NOT_CONNECTED: VercelCase = { status: { ok: ABSENT.vercel } }

describe("Vercel card: connecting", () => {
	it("token, team, settings, connect: each step sends once and the connection closes the dialog", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(NOT_CONNECTED)
					s.send(Msg.ClickedConfigure({ target: "connect" }))
					expect(s.model.configure?.target).toBe("connect")
					s.send(Msg.ChangedToken({ value: ` ${TOKEN}\n` }))
					s.send(Msg.SubmittedToken()).expectExact(DiscoverVercel)
					expect(argsOf(s)).toEqual([{ token: TOKEN, forTeam: null }])
					s.keepPending(DiscoverVercel)
					s.send(Msg.SubmittedToken())
					expect(s.pending).toHaveLength(1)
					s.resolve(DiscoverVercel, discovered(TEAMS, []))
					expect(s.model.configure?.teams).toEqual(TEAMS)
					expect(s.model.configure?.team).toBeNull()
					s.send(Msg.PickedTeam({ id: "team_acme" }))
					s.send(Msg.SubmittedTeam()).expectExact(DiscoverVercel)
					expect(argsOf(s)).toEqual([{ token: TOKEN, forTeam: "team_acme" }])
					s.resolve(DiscoverVercel, discovered(TEAMS, PICKABLE))
					expect(s.model.configure?.projects).toEqual(PICKABLE)
					s.send(Msg.ToggledSignal({ signal: "speedInsightsEnabled" }))
					s.send(Msg.SubmittedConnect()).expectExact(ConnectVercel)
					expect(argsOf(s)).toEqual([
						{
							mode: "connect",
							token: TOKEN,
							teamId: "team_acme",
							draft: expect.objectContaining({
								speedInsightsEnabled: true,
								projectScope: "all",
							}),
						},
					])
					s.keepPending(ConnectVercel)
					s.send(Msg.SubmittedConnect())
					s.send(Msg.ClosedConfigure())
					expect(s.pending).toHaveLength(1)
					expect(s.model.configure).not.toBeNull()
					s.resolve(ConnectVercel, "Acme")
					expect(s.model.configure).toBeNull()
					expect(argsOf(s)).toEqual([
						{
							type: "success",
							title: "Connected Acme",
							description: "Vercel starts delivering within a minute.",
						},
						{ names: ["vercel"] },
					])
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("warns before connecting a team Vercel reports on Hobby", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(caseOf("connect-settings-hobby"))
					s.expect(text("Side is on Vercel's Hobby plan")).toExist()
					const pro = yield* given(caseOf("connect-settings"))
					pro.expect(text("Acme is on Vercel's Hobby plan")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a single team skips the team step; picking projects with none picked cannot connect", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(NOT_CONNECTED)
					s.send(Msg.ClickedConfigure({ target: "connect" }))
					s.send(Msg.ChangedToken({ value: TOKEN }))
					s.send(Msg.SubmittedToken())
					s.resolve(DiscoverVercel, discovered([team("team_acme", "Acme", "pro")], PICKABLE))
					expect(s.model.configure?.team).toBe("team_acme")
					expect(s.model.configure?.projects).toEqual(PICKABLE)
					s.send(Msg.ChangedScope({ scope: "some" }))
					s.send(Msg.SubmittedConnect())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ToggledProject({ id: "prj_docs" }))
					s.send(Msg.SubmittedConnect()).expectExact(ConnectVercel)
					expect(argsOf(s)[0]).toMatchObject({
						draft: { projectScope: "some", projectIds: ["prj_docs"] },
					})
					s.fail(ConnectVercel, "Drains need a Pro or Enterprise team.")
					expect(s.model.configure?.error).toBe("Drains need a Pro or Enterprise team.")
					expect(s.model.configure?.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Back to the team step and a new pick keeps the settings, minus projects the new team lacks", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(NOT_CONNECTED)
					s.send(Msg.ClickedConfigure({ target: "connect" }))
					s.send(Msg.ChangedToken({ value: TOKEN }))
					s.send(Msg.SubmittedToken())
					s.resolve(DiscoverVercel, discovered(TEAMS, []))
					s.send(Msg.PickedTeam({ id: "team_acme" }))
					s.send(Msg.SubmittedTeam())
					s.resolve(DiscoverVercel, discovered(TEAMS, MANY_PICKABLE))
					s.send(Msg.ChangedScope({ scope: "some" }))
					s.send(Msg.ToggledProject({ id: "prj_web" }))
					s.send(Msg.ToggledProject({ id: "prj_blog" }))
					s.send(Msg.ChangedSampling({ value: "0.25" }))
					s.send(Msg.ClickedConfigureBack())
					expect(s.model.configure?.projects).toBeNull()
					expect(s.model.configure?.teams).toEqual(TEAMS)
					s.send(Msg.PickedTeam({ id: "team_labs" }))
					s.send(Msg.SubmittedTeam())
					expect(argsOf(s)).toEqual([{ token: TOKEN, forTeam: "team_labs" }])
					s.resolve(DiscoverVercel, discovered(TEAMS, PICKABLE))
					expect(s.model.configure?.draft).toMatchObject({
						projectScope: "some",
						projectIds: ["prj_web"],
						samplingRate: 0.25,
					})
					// From the team step, Back is the token again.
					s.send(Msg.ClickedConfigureBack())
					s.send(Msg.ClickedConfigureBack())
					expect(s.model.configure?.teams).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused token stays on the token step with Vercel's reason; a token seeing no team says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(NOT_CONNECTED)
					s.send(Msg.ClickedConfigure({ target: "connect" }))
					s.send(Msg.ChangedToken({ value: "short" }))
					s.send(Msg.SubmittedToken())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ChangedToken({ value: TOKEN }))
					s.send(Msg.SubmittedToken())
					s.fail(DiscoverVercel, "Vercel didn't accept this token.")
					expect(s.model.configure).toMatchObject({
						error: "Vercel didn't accept this token.",
						teams: null,
					})
					s.send(Msg.SubmittedToken())
					s.resolve(DiscoverVercel, discovered([], []))
					expect(s.model.configure?.error).toBe(
						"This token can't see any team. Create it with a team scope.",
					)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Vercel card: configure", () => {
	const CONNECTED: VercelCase = { status: { ok: VERCEL_CONNECTED } }

	it("a change that forwards less asks first; confirming saves only what changed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					s.send(Msg.ClickedConfigure({ target: "configure" }))
					s.send(Msg.ToggledSignal({ signal: "aiGatewayEnabled" }))
					s.send(Msg.ClickedSave())
					expect(s.model.configure?.isConfirmOpen).toBe(true)
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ConfirmedSave()).expectExact(SaveVercelSettings)
					// Only the switch that changed.
					expect(argsOf(s)).toStrictEqual([
						{ request: new VercelSettingsRequest({ aiGatewayEnabled: false }) },
					])
					s.keepPending(SaveVercelSettings)
					s.send(Msg.ClosedConfirm())
					expect(s.model.configure?.isConfirmOpen).toBe(true)
					s.resolve(SaveVercelSettings, Component.noop)
					expect(s.model.configure).toBeNull()
					expect(argsOf(s)).toEqual([
						{ type: "success", title: "Drains updated on Vercel", description: "" },
						{ names: ["vercel"] },
					])
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a change that forwards more applies at once; a refusal stays in the dialog", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					s.send(Msg.ClickedConfigure({ target: "configure" }))
					s.send(Msg.ToggledSignal({ signal: "auditLogEnabled" }))
					s.send(Msg.ClickedSave()).expectExact(SaveVercelSettings)
					expect(s.model.configure?.isConfirmOpen).toBe(false)
					s.fail(SaveVercelSettings, "Vercel answered 403")
					expect(s.model.configure).toMatchObject({ error: "Vercel answered 403", isSaving: false })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("nothing changed, nothing to save", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...CONNECTED, configure: { target: "configure" } })
					s.expect(button("Save and apply")).toHaveAttribute("disabled")
					const t = yield* story(CONNECTED)
					t.send(Msg.ClickedConfigure({ target: "configure" }))
					t.send(Msg.ClickedSave())
					expect(t.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a new token is saved for the same team with the saved settings", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					s.send(Msg.ClickedConfigure({ target: "token" }))
					s.send(Msg.ChangedToken({ value: TOKEN }))
					s.send(Msg.SubmittedToken()).expectExact(ConnectVercel)
					expect(argsOf(s)[0]).toMatchObject({ mode: "token", teamId: "team_acme", token: TOKEN })
					s.resolve(ConnectVercel, "Acme")
					expect(argsOf(s)[0]).toEqual({
						type: "success",
						title: "Vercel token updated",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
