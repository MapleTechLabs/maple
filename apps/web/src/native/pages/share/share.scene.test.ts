// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the share page draws, as the Foldkit `share/share.scene.test.ts` and `share-board.scene.test.ts`
// held it: the refusal cards, the framing check, groups and tabs, resolved variables, pinned windows
// and the appearance override.
import { publicHttpErrorBody, ShareForbiddenError } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { componentHtml } from "@maple/views/parity/render"
import { Effect, Layer, type Scope, String as Str } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { describe, expect, it } from "vitest"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { ResolveShareLink, sectionsOf } from "../../queries/share"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { entryModel, type ShareModel, type SharedDashboard, type ShareProps, type ShareWidget } from "./def"
import { completeBatch } from "./logic"
import { ApplyShareAppearance, GoToSignIn } from "./messages"
import { shareFixtureLayer } from "./fixtures"
import { appearanceOf, seededSharePage } from "./SharePage"

const NOW = Date.parse("2026-10-01T12:00:00Z")
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const { role } = HtmlLocator
const text = (value: string) => Locator.text(value)

const propsOf = (search: ShareProps["search"] = {}, token = "tok"): ShareProps => ({
	token,
	search,
	context: fixtureNativeContext({ orgId: "public", timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

const widget = (id: string, extra: Partial<ShareWidget> = {}): ShareWidget => ({
	id,
	visualization: "markdown",
	display: { title: id, markdown: { content: "note" } },
	layout: { x: 0, y: 0, w: 3, h: 4 },
	dataSource: { kind: "static" },
	...extra,
})

const share = (
	widgets: ReadonlyArray<ShareWidget>,
	extra: Partial<SharedDashboard> = {},
): SharedDashboard => ({
	mode: "public",
	scope: "dashboard",
	embeddable: false,
	dashboard: {
		id: "dash_1",
		name: "Platform overview",
		timeRange: { type: "relative", value: "6h" },
		widgets,
		sections: [
			{
				id: "s1",
				title: "Latency",
				tabs: [
					{ id: "a", title: "Overview" },
					{ id: "b", title: "Breakdown" },
				],
			},
		],
	},
	...extra,
})

/** Resolved at `NOW` and measured: the grid is 1200 px wide. */
const RESOLVED: Partial<ShareModel> = { nowMs: NOW, gridWidth: 1200 }

/** The page's HTML, seeded with `seed`, its token answering `resolve` (with every tile and child drawn). */
const draw = (
	board: SharedDashboard | null,
	seed: Partial<ShareModel> = RESOLVED,
	search: ShareProps["search"] = {},
	layer = shareFixtureLayer({ isPending: true }),
) =>
	componentHtml(
		seededSharePage(seed),
		propsOf(search),
		board === null
			? layer
			: Layer.merge(
					layer,
					ResolveShareLink.toLayer(() => Effect.succeed({ _tag: "Ready" as const, share: board })),
				),
	)

const has = (html: string, value: string) => Str.includes(value)(html)

describe("share page view", () => {
	it("an unknown link renders the unavailable card", async () => {
		const html = await draw(null, RESOLVED, {}, shareFixtureLayer({ error: { _tag: "NotFound" } }))
		expect(has(html, "This link isn&#39;t available") || has(html, "This link isn't available")).toBe(
			true,
		)
	})

	it("a resolved board with no widgets shows its name and the empty card", async () => {
		const html = await draw(share([]))
		expect(has(html, "Platform overview")).toBe(true)
		expect(has(html, "This dashboard has no charts yet")).toBe(true)
	})

	it("a signed-in viewer whose role can't read telemetry is told so, with the server's denial", async () => {
		const denial = Policy.denialFor("telemetry:read").message
		const http = HttpClient.make((request) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					Response.json(
						{ error: publicHttpErrorBody(new ShareForbiddenError({ message: denial })) },
						{ status: 403 },
					),
				),
			),
		)
		const client = Layer.effect(
			MapleApiV2Client,
			HttpApiClient.make(MapleApiV2, { baseUrl: "https://api.test" }),
		).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http)))
		const html = await componentHtml(
			seededSharePage(RESOLVED),
			propsOf({}, "tok_org_only"),
			Layer.merge(
				shareFixtureLayer({ isPending: true }),
				ResolveShareLink.layer.pipe(Layer.provide(client)),
			),
		)
		expect(has(html, "role can")).toBe(true)
		expect(
			has(html, "Your role can&#39;t view this dashboard") ||
				has(html, "Your role can't view this dashboard"),
		).toBe(true)
		expect(has(html, Str.replaceAll("'", "&#39;")(denial)) || has(html, denial)).toBe(true)
		expect(has(html, "This link isn")).toBe(false)
	})

	it("a framed link the server did not mark embeddable renders the not-embeddable card", async () => {
		const html = await draw(share([widget("root")]), { ...RESOLVED, isFramed: true })
		expect(has(html, "This link can")).toBe(true)
		expect(has(html, "Platform overview")).toBe(false)
	})

	it("grouped tiles render under their group, on the active tab", async () => {
		const html = await draw(
			share([
				widget("root"),
				widget("in-a", { sectionId: "s1", tabId: "a" }),
				widget("in-b", { sectionId: "s1", tabId: "b" }),
			]),
		)
		expect(has(html, "Latency")).toBe(true)
		expect(html).toMatch(/aria-selected="true"[^>]*role="tab"[^>]*>(?:<[^>]+>)*Overview/)
		expect(html).toMatch(/aria-selected="false"[^>]*role="tab"[^>]*>(?:<[^>]+>)*Breakdown/)
		expect(has(html, 'title="in-a"')).toBe(true)
		expect(has(html, 'title="in-b"')).toBe(false)
	})

	it("titles read the variables the server resolved for a live batch", async () => {
		const board = share([
			widget("root", { display: { title: "Throughput for $service", markdown: { content: "x" } } }),
		])
		const base = { ...RESOLVED, states: {}, requested: {}, failedKeys: {} } as const
		const stale = completeBatch({ ...entryModel, ...base }, "tok", {
			batchId: 0,
			keys: {},
			states: {},
			variables: { service: "api" },
		}).model
		expect(stale.variables).toEqual({})
		const live = completeBatch({ ...entryModel, ...base, requested: { root: "k" } }, "tok", {
			batchId: 0,
			keys: { root: "k" },
			states: { root: { _tag: "Loading" } },
			variables: { service: "api" },
		}).model
		expect(has(await draw(board, live), "Throughput for api")).toBe(true)
	})

	it("a tile pinned to its own window shows the window in its header", async () => {
		const html = await draw(share([widget("root", { timeRange: { type: "relative", value: "7d" } })]))
		expect(has(html, "Last 7 days")).toBe(true)
	})

	it("sections in a shape this build cannot read drop the grouping, not the board", () => {
		expect(sectionsOf({ sections: [{ id: 1 }] })).toEqual([])
		expect(
			sectionsOf({ sections: [{ id: "s", title: "S", tabs: [{ id: "t", title: "T" }] }] }),
		).toHaveLength(1)
	})

	it("only a theme override or an embed changes the page's appearance, and the mount carries it", () =>
		run(
			Effect.gen(function* () {
				expect(appearanceOf({})).toBeNull()
				expect(appearanceOf({ theme: "sepia" })).toBeNull()
				expect(appearanceOf({ theme: "light" })).toEqual({ theme: "light", isEmbed: false })
				const s = yield* HtmlScene.make(
					seededSharePage(RESOLVED),
					propsOf({ embed: true, theme: "dark" }),
				)
				s.loaded("share", { _tag: "Ready", share: share([]) })
					.keepPending("themeColors")
					.keepPending("chartRuntime")
					.expectMount(ApplyShareAppearance({ theme: "dark", isEmbed: true }))
			}),
		))

	it("an org-only link asks for sign-in and the button leaves for /sign-in", () =>
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(seededSharePage(RESOLVED), propsOf())
				s.loaded("share", { _tag: "Failed", error: { _tag: "SignInRequired" } })
					.keepPending("themeColors")
					.keepPending("chartRuntime")
				s.expect(text("Sign in to view this dashboard")).toExist()
				s.click(role("button", { name: "Sign in" }))
					.expectExact(GoToSignIn)
					.resolve(GoToSignIn, undefined)
				expect(s.pending).toHaveLength(0)
			}),
		))
})
