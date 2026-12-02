// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Local's root, ported from the Foldkit root's update tests (`update-page.test.ts`,
// `shell/mobile.test.ts`): the probe and the signed-out redirect, refresh in place, the shared
// presence read, the pages' navigation requests and the mobile sheet.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import type { RootRequest } from "../native/requests"
import { ProbeOutcome } from "../server/state"
import {
	ApplyTheme,
	GoBackInHistory,
	LoadExternal,
	NavigateHash,
	ProbeServer,
	RefreshPages,
	SaveRange,
	SaveSidebarState,
	WaitBeforeProbe,
} from "./commands"
import { FRAME_ENV } from "./frame-fixtures"
import { LocalRootNoDeps } from "./LocalRoot"
import { RootMessage, type RootProps } from "./model"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof LocalRootNoDeps>

const PROPS: RootProps = {
	env: FRAME_ENV,
	hash: "/traces",
	rememberedRange: "1h",
	isSidebarOpen: true,
	isMobile: false,
	theme: "dark",
	timeFormat: { locale: "en-US", timeZone: "UTC" },
}

const REQUESTS = "root-requests"
const request = (value: RootRequest) => RootMessage.GotRequest({ request: value })

const pendingNames = (s: Steps) => Arr.map(s.pending, (run) => run.command.name)
const argsOf = (s: Steps, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === name))?.command.args

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))
const presenceArgs = (s: Steps) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "presence"))?.args,
	)

const probed = (outcome: ProbeOutcome) => RootMessage.CompletedProbe({ outcome, checkedAtMs: 1_000 })

/** Ends a test: an outstanding probe answers, and the timer it starts is retired by a newer version. */
const drained = (s: Steps) => {
	if (Arr.contains(pendingNames(s), ProbeServer.key))
		s.resolve(ProbeServer, probed(ProbeOutcome.Ok({ lastIngestAtMs: 1 })))
	const timers = Arr.filter(pendingNames(s), (name) => name === "local/WaitBeforeProbe")
	Arr.forEach(timers, () => s.resolve(WaitBeforeProbe, RootMessage.ElapsedProbeDelay({ version: -1 })))
	return s
}

/** Opened, and the first probe answered connected. */
const settled = (props: RootProps = PROPS) =>
	Effect.gen(function* () {
		const s = yield* Story.make(LocalRootNoDeps, props)
		s.resolve(ApplyTheme, Component.noop)
			.resolve(ProbeServer, probed(ProbeOutcome.Ok({ lastIngestAtMs: 1 })))
			.keepPending(WaitBeforeProbe)
		return s
	})

describe("local root", () => {
	it("opening applies the OS theme and probes the server; a refusal rechecks quickly", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(LocalRootNoDeps, PROPS)
				assert.deepStrictEqual(pendingNames(s), ["local/ApplyTheme", ProbeServer.key])
				s.resolve(ApplyTheme, Component.noop).resolve(ProbeServer, probed(ProbeOutcome.Refused()))
				assert.deepStrictEqual(argsOf(s, "local/WaitBeforeProbe"), { version: 1, delayMs: 1_000 })
				drained(s)
			}),
		))

	it("a 401 sends the bundled UI to the sign-in page; the hosted UI keeps probing", () =>
		story(
			Effect.gen(function* () {
				const rejected = probed(ProbeOutcome.Rejected({ status: 401, detail: "" }))
				const signedOut = yield* Story.make(LocalRootNoDeps, PROPS)
				signedOut.resolve(ApplyTheme, Component.noop).resolve(ProbeServer, rejected)
				assert.deepStrictEqual(argsOf(signedOut, "local/LoadExternal"), { href: "/login" })
				signedOut.resolve(LoadExternal, Component.noop)

				const hosted = yield* Story.make(LocalRootNoDeps, {
					...PROPS,
					env: { ...FRAME_ENV, isHosted: true },
				})
				hosted.resolve(ApplyTheme, Component.noop).resolve(ProbeServer, rejected)
				assert.deepStrictEqual(pendingNames(hosted), ["local/WaitBeforeProbe"])
				drained(hosted)
			}),
		))

	it("an empty state reads the presence; a refresh in place re-probes and reads it again", () =>
		story(
			Effect.gen(function* () {
				const s = yield* settled()
				assert.strictEqual(presenceArgs(s), undefined)
				s.subscription(REQUESTS, request({ _tag: "RequestedSignalPresence" })).keepPending("presence")
				assert.deepStrictEqual(presenceArgs(s), { apiBase: "", version: 0 })
				s.subscription(REQUESTS, request({ _tag: "RefetchedInPlace" })).keepPending("presence")
				assert.deepStrictEqual(presenceArgs(s), { apiBase: "", version: 1 })
				assert.include(pendingNames(s), ProbeServer.key)
				drained(s)
			}),
		))

	it("the stale-data notice's Try again probes now and refreshes the open page", () =>
		story(
			Effect.gen(function* () {
				const s = yield* settled()
				s.send(RootMessage.ClickedRetryStaleData())
				assert.includeMembers(pendingNames(s), [ProbeServer.key, RefreshPages.key])
				drained(s.resolve(RefreshPages, Component.noop))
			}),
		))

	it("a page's navigation pushes, a range pick is remembered and replaces, Back without history opens the list", () =>
		story(
			Effect.gen(function* () {
				const s = yield* settled()
				s.subscription(
					REQUESTS,
					request({ _tag: "RequestedNavigation", hash: "#/traces/abc", isReplace: false }),
				)
				assert.deepStrictEqual(argsOf(s, "local/NavigateHash"), {
					hash: "#/traces/abc",
					isReplace: false,
				})
				s.resolve(NavigateHash, Component.noop)
				s.subscription(
					REQUESTS,
					request({ _tag: "RememberedRange", range: "6h", hash: "#/traces?range=6h" }),
				)
				assert.deepStrictEqual(argsOf(s, "local/SaveRange"), { range: "6h" })
				assert.deepStrictEqual(argsOf(s, "local/NavigateHash"), {
					hash: "#/traces?range=6h",
					isReplace: true,
				})
				s.resolve(NavigateHash, Component.noop).resolve(SaveRange, Component.noop)
				s.subscription(REQUESTS, request({ _tag: "RequestedBack", fallbackHash: "#/traces" }))
				assert.deepStrictEqual(argsOf(s, "local/NavigateHash"), {
					hash: "#/traces",
					isReplace: false,
				})
				s.resolve(NavigateHash, Component.noop)
				drained(s)
			}),
		))

	it("Back after an in-app move steps back in history", () =>
		story(
			Effect.gen(function* () {
				const s = yield* settled()
				s.subscription("root-hash", RootMessage.ChangedHash({ hash: "/traces/abc" }))
				s.subscription(REQUESTS, request({ _tag: "RequestedBack", fallbackHash: "#/traces" }))
				assert.include(pendingNames(s), "local/GoBackInHistory")
				assert.notInclude(pendingNames(s), "local/NavigateHash")
				s.resolve(GoBackInHistory, Component.noop)
				drained(s)
			}),
		))

	it("below md the trigger opens and closes the sheet without saving the rail state; a link closes it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* settled({ ...PROPS, isMobile: true })
				s.send(RootMessage.ClickedToggleSidebar())
				assert.isTrue(s.model.isSidebarOpenMobile)
				assert.notInclude(pendingNames(s), "local/SaveSidebarState")
				s.subscription("root-hash", RootMessage.ChangedHash({ hash: "/logs" }))
				assert.isFalse(s.model.isSidebarOpenMobile)
				s.send(RootMessage.ClickedToggleSidebar()).send(
					RootMessage.ChangedViewport({ isMobile: false }),
				)
				assert.isFalse(s.model.isSidebarOpenMobile)
				s.send(RootMessage.ClickedToggleSidebar())
				assert.isFalse(s.model.isSidebarOpen)
				assert.deepStrictEqual(argsOf(s, "local/SaveSidebarState"), { isOpen: false })
				s.resolve(SaveSidebarState, Component.noop)
				drained(s)
			}),
		))
})
