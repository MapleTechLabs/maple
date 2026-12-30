// Share and embed links, ported from the Foldkit share scene test.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"

import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { RefreshDashboardShares } from "../../../queries/dashboard-view"
import type { ShareRow } from "./lib/share"
import { BOARD, EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { MeasureViewGrid, ReadViewClock, ViewMessage } from "./messages"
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

it("dashboard view: sharing", async () => {
	// a picked expiry preset writes the board link once and keeps its mode
	await expectSteps(
		Effect.gen(function* () {
			const s = openShare(yield* withShares([BOARD_ORG]))
			s.send(ViewMessage.PickedShareExpiry({ value: "7" })).expectExact(WriteBoardShare)
			assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardExpiry", mode: "org", days: 7 }])
			assert.isTrue(s.model.isShareBusy)
			s.keepPending(WriteBoardShare)
			s.send(ViewMessage.PickedShareExpiry({ value: "30" })).expectExact(WriteBoardShare)
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.loaded("shares", [BOARD_ORG])
			// The stored expiry's own entry is not a preset, and an unshared board has nothing to expire.
			const current = openShare(yield* withShares([BOARD_ORG]))
			current.send(ViewMessage.PickedShareExpiry({ value: "current" })).expectNone()
			const unshared = openShare(yield* withShares([]))
			unshared.send(ViewMessage.PickedShareExpiry({ value: "7" })).expectNone()
		}),
	)

	// a picked access writes once and holds the pick until the list confirms it
	await expectSteps(
		Effect.gen(function* () {
			const s = openShare(yield* withShares([]))
			s.send(ViewMessage.PickedShareAccess({ value: "public" })).expectExact(WriteBoardShare)
			assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardMode", access: "public" }])
			assert.strictEqual(s.model.pendingAccess, "public")
			s.keepPending(WriteBoardShare)
			s.send(ViewMessage.PickedShareAccess({ value: "org" })).expectExact(WriteBoardShare)
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			assert.strictEqual(s.model.pendingAccess, "public")
			s.loaded("shares", [BOARD_PUBLIC])
			assert.strictEqual(s.model.pendingAccess, null)
		}),
	)
})

it("an expiry picked before the list is read again never makes the board public again", () =>
	expectSteps(
		Effect.gen(function* () {
			const s = openShare(yield* withShares([BOARD_PUBLIC]))
			s.send(ViewMessage.PickedShareAccess({ value: "org" }))
			assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardMode", access: "org" }])
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			assert.isTrue(s.model.isShareBusy)
			const before = writesOf(s)
			s.keepPending(WriteBoardShare)
			s.send(ViewMessage.PickedShareExpiry({ value: "7" }))
			s.send(ViewMessage.ClickedReplaceShare()).send(ViewMessage.ConfirmedReplaceShare())
			openEmbed(s, "total-errors")
			s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
			assert.deepStrictEqual(writesOf(s), before)
			s.loaded("shares", [BOARD_ORG])
			assert.isFalse(s.model.isShareBusy)
			assert.deepStrictEqual(writesOf(s), [])
			s.send(ViewMessage.PickedShareExpiry({ value: "7" }))
			assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardExpiry", mode: "org", days: 7 }])
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.loaded("shares", [BOARD_ORG])
		}),
	))

it("a share write leaves the list on the cache entry the next visit reads", () =>
	expectSteps(
		Effect.gen(function* () {
			const argsOf = (visit: Scene) =>
				Option.getOrUndefined(Arr.findFirst(visit.queryInfo, (info) => info.name === "shares"))?.args
			const s = openShare(yield* withShares([]))
			s.send(ViewMessage.PickedShareAccess({ value: "public" }))
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.loaded("shares", [BOARD_PUBLIC])
			assert.isDefined(argsOf(s))
			assert.deepStrictEqual(argsOf(s), argsOf(yield* withShares([])))
		}),
	))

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
				minted.loaded("shares", [
					BOARD_PUBLIC,
					{ widgetId: "total-errors", mode: "public", token: "c" },
				])

				const s = yield* withShares([BOARD_ORG])
				openEmbed(s, "total-errors").expectExact(ReadShareOrigin)
				s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
				assert.isTrue(s.model.isEmbedOpen)
				s.send(ViewMessage.ClickedMakePublic()).expectExact(WriteBoardShare)
				assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardMode", access: "public" }])
				s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
				s.loaded("shares", [BOARD_PUBLIC])
				assert.deepStrictEqual(writesOf(s), [{ _tag: "MintChart", widgetId: "total-errors" }])
				s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
				s.loaded("shares", [BOARD_PUBLIC, { widgetId: "total-errors", mode: "public", token: "c" }])
				assert.isFalse(s.model.isShareBusy)
				assert.deepStrictEqual(writesOf(s), [])
			}),
		))
})

it("a chart link waiting on a list that failed to read is made once the list answers", () =>
	expectSteps(
		Effect.gen(function* () {
			const s = yield* withShares([BOARD_ORG])
			openEmbed(s, "total-errors").expectExact(ReadShareOrigin)
			s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
			s.send(ViewMessage.ClickedMakePublic()).expectExact(WriteBoardShare)
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.loadFailed("shares", toLoadFailure("offline"))
			assert.deepStrictEqual(writesOf(s), [])
			assert.isFalse(s.model.isShareBusy)
			s.send(ViewMessage.ClickedRetryShares()).resolve(RefreshDashboardShares, Component.noop)
			s.loaded("shares", [BOARD_PUBLIC])
			assert.deepStrictEqual(writesOf(s), [{ _tag: "MintChart", widgetId: "total-errors" }])
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.loaded("shares", [BOARD_PUBLIC])
		}),
	))

it("embedding from a board whose link expired offers to share it again, without the expiry", () =>
	expectSteps(
		Effect.gen(function* () {
			const expired = { ...BOARD_PUBLIC, expiresAt: "2020-01-01T00:00:00.000Z" }
			const s = yield* withShares([expired])
			openEmbed(s, "total-errors").expectExact(ReadShareOrigin)
			s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
			s.send(ViewMessage.ClickedMakePublic()).expectExact(WriteBoardShare)
			assert.deepStrictEqual(writesOf(s), [{ _tag: "SetBoardExpiry", mode: "public", days: null }])
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.loaded("shares", [BOARD_PUBLIC])
			assert.deepStrictEqual(writesOf(s), [{ _tag: "MintChart", widgetId: "total-errors" }])
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.loaded("shares", [BOARD_PUBLIC])
		}),
	))

it("the embed dialog names the expiry only on a public board", () =>
	expectSteps(
		Effect.gen(function* () {
			const past = { expiresAt: "2020-01-01T00:00:00.000Z" }
			const dialogOf = (board: ShareRow) =>
				Effect.gen(function* () {
					const opened = yield* withShares([board])
					openEmbed(opened, "total-errors").expectExact(ReadShareOrigin)
					opened.resolve(
						ReadShareOrigin,
						ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }),
					)
					const s = yield* HtmlScene.make(ViewPageNoDeps, viewFixtureProps("org_story"))
					s.given(opened.model, {
						grants: EDITOR,
						board: { _tag: "Document", document: BOARD },
						shares: [board],
					})
					s.keepPending("themeColors").keepPending("chartRuntime")
					s.expectMount(MeasureViewGrid())
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					return s
				})
			const org = yield* dialogOf({ ...BOARD_ORG, ...past })
			org.expect(Locator.text("This dashboard is shared with your organization only")).toExist()
			org.expect(Locator.text("This dashboard's link expired")).toBeAbsent()
			const expired = yield* dialogOf({ ...BOARD_PUBLIC, ...past })
			expired.expect(Locator.text("This dashboard's link expired")).toExist()
		}),
	))

it("a share list that failed to load never reads as Not shared, and can be read again", () =>
	expectSteps(
		Effect.gen(function* () {
			const opened = openShare(yield* withShares([]))
			const s = yield* HtmlScene.make(ViewPageNoDeps, viewFixtureProps("org_story"))
			s.given(opened.model, { grants: EDITOR, board: { _tag: "Document", document: BOARD } })
			s.keepPending("themeColors").keepPending("chartRuntime")
			s.expectMount(MeasureViewGrid())
			s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
			s.expect(Locator.text("Not shared")).toBeAbsent()
			s.loadFailed("shares", toLoadFailure("offline"))
			s.expect(Locator.text("Not shared")).toBeAbsent()
			s.expect(Locator.text("Couldn't load sharing settings")).toExist()
			s.click(HtmlLocator.role("button", { name: "Try again" }))
			s.resolve(RefreshDashboardShares, Component.noop)
			s.loaded("shares", [BOARD_PUBLIC])
			s.expect(Locator.text("Anyone with the link")).toExist()
		}),
	))
