// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Share and embed links, ported from the Foldkit share scene test.
import { Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import type { ShareRow } from "../../../../page/dashboards/view/share"
import { BOARD, EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { ReadShareOrigin, WriteBoardShare } from "./share-writes"
import { ViewPageNoDeps } from "./ViewPage"

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const BOARD_ORG: ShareRow = { widgetId: null, mode: "org", token: "t" }
const BOARD_PUBLIC: ShareRow = { widgetId: null, mode: "public", token: "t" }

/** The board entered with its share links read as `rows`. */
const withShares = (rows: ReadonlyArray<ShareRow>) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story"))
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime")
		s.loaded("board", { _tag: "Document", document: BOARD })
		s.loaded("shares", rows)
		return s
	})

type Scene = Effect.Success<ReturnType<typeof withShares>>

/** "Share…" from More: the dialog opens and reads the page origin. */
const openShare = (s: Scene) => {
	s.send(ViewMessage.PickedMoreAction({ value: "share" })).expectExact(ReadShareOrigin)
	s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
	return s
}

/** A chart's "Embed chart" pick. */
const openEmbed = (s: Scene, widgetId: string) =>
	s.send(ViewMessage.PickedWidgetAction({ widgetId, value: "embed" }))

/** The share writes pending now, as their `write` args. */
const writesOf = (s: Scene) =>
	Arr.flatMap(s.pending, (entry) =>
		entry.command.name === WriteBoardShare.key &&
		typeof entry.command.args === "object" &&
		entry.command.args !== null &&
		"write" in entry.command.args
			? [entry.command.args.write]
			: [],
	)

/** The generation the share list is read under now: each successful write reads it again. */
const sharesArgsOf = (s: Scene) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === "shares"))?.args

const generation = (n: number) => ({ dashboardId: "dash_platform", generation: n })

describe("dashboard view: sharing", () => {
	it("a picked expiry preset writes the board link once and keeps its mode", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = openShare(yield* withShares([BOARD_ORG]))
				s.send(ViewMessage.PickedShareExpiry({ value: "7" })).expectExact(WriteBoardShare)
				assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardExpiry", mode: "org", days: 7 }])
				assert.isTrue(s.model.isShareBusy)
				s.keepPending(WriteBoardShare)
				s.send(ViewMessage.PickedShareExpiry({ value: "30" })).expectExact(WriteBoardShare)
				s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
				s.keepPending("shares")
				// The stored expiry's own entry is not a preset, and an unshared board has nothing to expire.
				const current = openShare(yield* withShares([BOARD_ORG]))
				current.send(ViewMessage.PickedShareExpiry({ value: "current" })).expectNone()
				const unshared = openShare(yield* withShares([]))
				unshared.send(ViewMessage.PickedShareExpiry({ value: "7" })).expectNone()
			}),
		))

	it("a picked access writes once and holds the pick until the list confirms it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = openShare(yield* withShares([]))
				s.send(ViewMessage.PickedShareAccess({ value: "public" })).expectExact(WriteBoardShare)
				assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardMode", access: "public" }])
				assert.strictEqual(s.model.pendingAccess, "public")
				s.keepPending(WriteBoardShare)
				s.send(ViewMessage.PickedShareAccess({ value: "org" })).expectExact(WriteBoardShare)
				s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
				assert.deepStrictEqual(sharesArgsOf(s), generation(1))
				assert.strictEqual(s.model.pendingAccess, "public")
				s.loaded("shares", [BOARD_PUBLIC])
				assert.strictEqual(s.model.pendingAccess, null)
			}),
		))

	it("a failed write drops the pick and shows the error", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = openShare(yield* withShares([]))
				s.send(ViewMessage.PickedShareAccess({ value: "org" }))
				s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: "Nope" }))
				assert.strictEqual(s.model.pendingAccess, null)
				assert.strictEqual(s.model.shareError, "Nope")
				assert.deepStrictEqual(sharesArgsOf(s), generation(0))
			}),
		))
})

describe("dashboard view: embedding a chart", () => {
	it("embedding on a public board mints the chart link; making a board public mints it after", () =>
		expectSteps(
			Effect.gen(function* () {
				const minted = yield* withShares([BOARD_PUBLIC])
				openEmbed(minted, "total-errors").expectExact(ReadShareOrigin, WriteBoardShare)
				assert.deepStrictEqual(writesOf(minted), [{ _tag: "MintChart", widgetId: "total-errors" }])
				minted.resolve(
					ReadShareOrigin,
					ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }),
				)
				minted.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
				minted.keepPending("shares")

				const s = yield* withShares([BOARD_ORG])
				openEmbed(s, "total-errors").expectExact(ReadShareOrigin)
				s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
				assert.isTrue(s.model.isEmbedOpen)
				s.send(ViewMessage.ClickedMakePublic()).expectExact(WriteBoardShare)
				assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardMode", access: "public" }])
				s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
				assert.deepStrictEqual(writesOf(s), [{ _tag: "MintChart", widgetId: "total-errors" }])
				assert.deepStrictEqual(sharesArgsOf(s), generation(1))
				s.keepPending("shares")
				s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
				// Each write reads the list again under its own generation; a late older answer cannot land.
				assert.deepStrictEqual(sharesArgsOf(s), generation(2))
				assert.isFalse(s.model.isShareBusy)
				s.loaded("shares", [BOARD_PUBLIC, { widgetId: "total-errors", mode: "public", token: "c" }])
				assert.deepStrictEqual(writesOf(s), [])
			}),
		))

	it("Embed chart opens over a list that failed to read, without minting", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* withShares([BOARD_PUBLIC])
				s.send(ViewMessage.CompletedShareWrite({ error: null }))
				s.loadFailed("shares", toLoadFailure(new TypeError("down")))
				openEmbed(s, "total-errors").expectExact(ReadShareOrigin)
				s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
				assert.isTrue(s.model.isEmbedOpen)
			}),
		))
})
