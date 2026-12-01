// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import {
	CopyButtonEvents,
	CopyButtonMessage,
	WaitCopyStatus,
	WriteClipboard,
} from "@maple/views/kit/CopyButton"
import { Effect, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { IDENTIFY_USERS_PROMPT } from "../../../page/kit/onboard-skill"
import type { UserProfile } from "./data"
import { type UserGroupStats, UserRail } from "./DetailView"
import { SOLO_DETAIL, SOLO_GROUP, USER_DETAIL, USERS_NOW, USERS_TIME_ZONE } from "./fixture-week"
import { AgentPromptButton } from "../../kit/AgentPromptButton"
import { NoUsersState } from "./States"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const EmptyDirectory = Html.component({
	name: "EmptyDirectory",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => NoUsersState(h, { docsHref: "/docs/explore/users" }),
})

describe("users empty state", () => {
	it("copies the identify-users agent prompt, then says so", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AgentPromptButton, { prompt: IDENTIFY_USERS_PROMPT })
					s.click(HtmlLocator.role("button", { name: "Build with your agent" })).expectExact(
						WriteClipboard,
					)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						text: IDENTIFY_USERS_PROMPT,
						generation: 1,
					})
					s.resolve(WriteClipboard, CopyButtonMessage.SucceededWriteClipboard({ generation: 1 }))
					s.emitted(CopyButtonEvents.Copied())
					s.expect(HtmlLocator.role("button", { name: "Prompt copied" })).toHaveAttribute(
						"data-copy-state",
						"copied",
					)
					s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 1 }))
					s.expect(HtmlLocator.role("button", { name: "Build with your agent" })).toHaveAttribute(
						"data-copy-state",
						"idle",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("offers the last month only when the window is narrower", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(EmptyDirectory, {})
					s.expect(HtmlLocator.role("button", { name: "Show the last month" })).toHaveCount(0)
					s.expect(HtmlLocator.role("link", { name: /How to identify users/ })).toHaveAttribute(
						"href",
						"/docs/explore/users",
					)
				}),
			),
		).resolves.toBeUndefined())
})

// The user page's right rail on its own: the group reads once, and a single namespace is a fact
// about the user, not a picker.

const RailProps = Schema.Struct({
	profile: Schema.Unknown,
	stats: Schema.Unknown,
	active: Schema.NullOr(Schema.String),
})

type RailInput = Readonly<{ profile: UserProfile; stats: UserGroupStats; active?: string }>

/** The rail for a fixture profile; the Model carries the fixture, as the props cannot type it. */
const railHost = (input: RailInput) =>
	Html.component({
		name: "UserRailHost",
		props: RailProps,
		/** The namespace the last row click asked for, `"none"` before any. */
		model: Schema.Struct({ picked: Schema.NullOr(Schema.String) }),
		message: Schema.Struct({ namespace: Schema.NullOr(Schema.String) }),
	}).make({
		init: () => ({ picked: "none" }),
		update: ($, { namespace }) => $.evolve({ picked: namespace }),
		view: (h, model) =>
			h.div.children(
				h.output.children(String(model.picked)),
				UserRail(
					h,
					input.profile,
					{ nowMs: USERS_NOW, timeZone: USERS_TIME_ZONE },
					{
						active: input.active ?? null,
						isPinned: false,
						onSelect: (namespace) => ({ namespace }),
						onClearPin: { namespace: null },
					},
					"/users?groups=grp",
					input.stats,
				),
			),
	})

const rail = (input: RailInput) =>
	HtmlScene.make(railHost(input), { profile: null, stats: null, active: input.active ?? null })

const ONLY_ACTIVE = "No one else in this group was active in this window"

describe("the user rail", () => {
	it("a group with no one else active says so instead of repeating the user's own numbers", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* rail({ profile: SOLO_DETAIL.profile, stats: SOLO_GROUP })
					s.expect(Locator.text(ONLY_ACTIVE, { exact: true })).toHaveCount(1)
					s.expect(Locator.text("Sessions per user", { exact: true })).toHaveCount(0)
					s.expect(Locator.text("Group id", { exact: true })).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a namespace picked on the page keeps the group's figures, which cover every namespace", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* rail({
						profile: USER_DETAIL.profile,
						stats: SOLO_GROUP,
						active: "payments",
					})
					s.expect(Locator.text(ONLY_ACTIVE, { exact: true })).toHaveCount(0)
					s.expect(Locator.text("Sessions per user", { exact: true })).toHaveCount(1)
					s.expect(
						HtmlLocator.role("link", { name: /See the 1 user in Northwind Traders/ }),
					).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a larger group shows its figures and links to its users", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* rail({
						profile: USER_DETAIL.profile,
						stats: { users: 4, activeToday: 1, withErrors: 2, sessions: 30, requests: 900 },
					})
					s.expect(Locator.text("Sessions per user", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("7.5", { exact: true })).toHaveCount(1)
					s.expect(
						HtmlLocator.role("link", { name: /See all 4 users in Northwind Traders/ }),
					).toHaveAttribute("href", "/users?groups=grp")
				}),
			),
		).resolves.toBeUndefined())

	it("one namespace is an Identity row; several are a picker with shares", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const solo = yield* rail({ profile: SOLO_DETAIL.profile, stats: null })
					solo.expect(Locator.text("Namespace", { exact: true })).toHaveCount(1)
					solo.expect(Locator.text("Namespaces", { exact: true })).toHaveCount(0)
					const several = yield* rail({ profile: USER_DETAIL.profile, stats: null })
					several.expect(Locator.text("Namespaces", { exact: true })).toHaveCount(1)
					several.expect(HtmlLocator.role("button", { name: /payments/ })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("one named namespace beside an unnamespaced service keeps the picker that narrows to it", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const mixed: UserProfile = {
						...SOLO_DETAIL.profile,
						services: [
							...SOLO_DETAIL.profile.services,
							{ service: "worker", namespace: "", signals: 40 },
						],
					}
					const s = yield* rail({ profile: mixed, stats: null })
					s.expect(Locator.text("Namespaces", { exact: true })).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: /core/ })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a device shows its browser and OS together as one named badge of marks, and the name itself when there is no mark", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const devices: UserProfile = {
						...SOLO_DETAIL.profile,
						devices: [
							{ browser: "Netscape", os: "Plan 9", sessions: 2 },
							...USER_DETAIL.profile.devices,
						],
					}
					const s = yield* rail({ profile: devices, stats: null })
					s.expect(HtmlLocator.role("img", { name: "Chrome 130 on macOS 15" })).toHaveCount(1)
					s.expect(HtmlLocator.role("img", { name: "Safari 18 on iOS 18" })).toHaveCount(1)
					s.expect(Locator.text("Chrome 130", { exact: true })).toHaveCount(0)
					s.expect(Locator.text("Netscape", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("Plan 9", { exact: true })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a device with only its OS known is named and drawn by the OS alone", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const osOnly: UserProfile = {
						...SOLO_DETAIL.profile,
						devices: [{ browser: "", os: "macOS 15", sessions: 4 }],
					}
					const s = yield* rail({ profile: osOnly, stats: null })
					s.expect(HtmlLocator.role("img", { name: "macOS 15" })).toHaveCount(1)
					s.expect(HtmlLocator.role("separator")).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a device recorded without versions names its OS beside the mark, so macOS and iOS differ", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const bare: UserProfile = {
						...SOLO_DETAIL.profile,
						devices: [
							{ browser: "Chrome", os: "macOS", sessions: 5 },
							{ browser: "Safari", os: "iOS", sessions: 2 },
						],
					}
					const s = yield* rail({ profile: bare, stats: null })
					s.expect(Locator.text("macOS", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("iOS", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("Chrome", { exact: true })).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a namespace row scopes the page to it, and the active one back to every namespace", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* rail({ profile: USER_DETAIL.profile, stats: null, active: "payments" })
					s.click(HtmlLocator.role("button", { name: /storefront/ }))
					s.expect(Locator.tag("output")).toHaveText("storefront")
					s.click(HtmlLocator.role("button", { name: /payments/ }))
					s.expect(Locator.tag("output")).toHaveText("null")
				}),
			),
		).resolves.toBeUndefined())
})
