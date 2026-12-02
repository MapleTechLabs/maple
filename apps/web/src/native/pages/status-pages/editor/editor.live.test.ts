// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The screen right after Publish, and where the page is read from, as the Foldkit editor's scene
// tests drove them.
import { Locator } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { statusPage } from "../../../../page/status-pages/shared/test-pages"
import { drawn, entered, type Fixture, KEY, pendingNames, role, run, text } from "./editor-test-kit"
import { EDITOR_PUBLIC_ID } from "./fixtures"
import { EditorMessage as Msg } from "./messages"

const PR = "https://status-pr-7.maple.dev"
const URL = `${PR}/s/${KEY}/acme-status`
const LIVE = { tab: "live" } as const
const publicUrlField = Locator.attr("id", "status-page-public-url")

/** The page drawn as a deployment serving `publicBaseUrl` has it. */
const shownAt = (publicBaseUrl: string, fixture: Fixture = LIVE, orgKey: string | null = KEY) =>
	drawn({ ...entered(fixture).model, publicBaseUrl, orgKey }, fixture)

describe("live screen", () => {
	it("a draft reached by link says it is not public, not that it is live", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shownAt(PR, { ...LIVE, page: statusPage({ draft: true }) })
					s.expect(role("heading", { name: "Acme Status is not public yet" })).toExist()
					s.expect(role("heading", { name: "Acme Status is live" })).toBeAbsent()
					// The publisher skips a draft, so its address would not resolve: no link to open.
					s.expect(role("link", { name: "Open" })).toBeAbsent()
					s.expect(role("link", { name: URL })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("with a status domain: the full address to copy and open, and the next steps", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shownAt(PR)
					s.expect(role("heading", { name: "Acme Status is live" })).toExist()
					s.expect(publicUrlField).toHaveValue(URL)
					s.expect(role("link", { name: "Open public page" })).toHaveAttribute("href", URL)
					// The copy button is the CopyableField kit's child component, held to its Foldkit original in the kit's parity test.
					s.expect(role("button", { name: "Get break-glass token" })).toExist()
					s.expect(role("link", { name: "Page JSON" })).toHaveAttribute(
						"href",
						`/status-pages/${EDITOR_PUBLIC_ID}?view=settings&section=advanced`,
					)
				}),
			),
		).resolves.toBeUndefined())

	it("no address, copy field or open link until the org key is derived, then the page's own", () =>
		expect(
			run(
				Effect.gen(function* () {
					const pending = yield* shownAt(PR, LIVE, null)
					pending.expect(publicUrlField).toBeAbsent()
					pending.expect(role("link", { name: "Open public page" })).toBeAbsent()
					pending.expect(role("link", { name: URL })).toBeAbsent()
					pending
						.expect(text("Public address appears once a status domain is configured"))
						.toBeAbsent()
					const keyed = yield* shownAt(PR)
					keyed.expect(publicUrlField).toHaveValue(URL)
					keyed.expect(role("link", { name: "Open public page" })).toHaveAttribute("href", URL)
				}),
			),
		).resolves.toBeUndefined())

	it("without a status domain: a note in place of the address, no link, and publishing still works", () => {
		const draft = entered({ page: statusPage({ draft: true, published_at: null }) }).send(
			Msg.ClickedPublish(),
		)
		expect(pendingNames(draft)).toContain("statusPageEditor/Publish")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* shownAt("")
					s.expect(text("Public address appears once a status domain is configured")).toExist()
					s.expect(publicUrlField).toBeAbsent()
					s.expect(role("link", { name: "Open public page" })).toBeAbsent()
					s.expect(role("button", { name: "Get break-glass token" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the header links the public page once a status domain is set", () =>
		expect(
			run(
				Effect.gen(function* () {
					const linked = yield* shownAt(PR, {})
					linked.expect(role("link", { name: URL })).toHaveAttribute("href", URL)
					const unlinked = yield* shownAt("", {})
					unlinked
						.expect(text("Public address appears once a status domain is configured"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an internal page is live for members in Maple: no public address and no break-glass token", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shownAt(PR, { ...LIVE, page: statusPage({ visibility: "internal" }) })
					s.expect(role("heading", { name: "Acme Status is live" })).toExist()
					s.expect(text("Only members of this organization can read it, in Maple.")).toExist()
					s.expect(
						text("Visitors can read it now. Changes you make go out within a minute."),
					).toBeAbsent()
					s.expect(publicUrlField).toBeAbsent()
					s.expect(role("link", { name: URL })).toBeAbsent()
					s.expect(role("link", { name: "Open dev preview" })).toHaveAttribute(
						"href",
						`/status-pages/${EDITOR_PUBLIC_ID}/view`,
					)
					s.expect(role("button", { name: "Get break-glass token" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("an engineer edits the page but cannot issue a break-glass token", () => {
		const engineer = { ...LIVE, grants: Policy.grantsOf(["org:engineer"]) }
		const s = entered(engineer)
		const before = s.pending.length
		s.send(Msg.ClickedRotateToken())
		expect(s.pending.length).toBe(before)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* shownAt(PR, engineer)
					scene.expect(role("button", { name: "Get break-glass token" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Get break-glass token issues one at once and shows it once", () => {
		const s = entered(LIVE).send(Msg.ClickedRotateToken())
		expect(pendingNames(s)).toContain("statusPageEditor/RotateToken")
		expect(s.model.isBreakGlassOpen).toBe(false)
	})
})
