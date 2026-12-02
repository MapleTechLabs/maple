// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The footer's on-call pill, ported from `shell/oncall.scene.test.ts` ("on-call pill"): what it says
// for the schedules' answer. The two frame-level cases there (the nav row keeps `aria-current`, the
// rail's shared tooltip) port with the frame; the read schedule stays in `shell/oncall`'s own tests.
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { type OnCallShift, OnCallSnapshot, onCallStatusOf } from "../root/shell/oncall"
import { NO_TIP, OnCallPill } from "./OnCallPill"

/** Mon 16 Nov 2026, 08:00 UTC: 09:00 CET for a Berlin viewer. */
const HANDOFF = Date.UTC(2026, 10, 16, 8)
const NOW = HANDOFF - 3 * 60 * 60_000
const WEEK = 7 * 24 * 60 * 60_000

const Host = Html.component({
	name: "OnCallPillHost",
	props: Schema.Struct({ snapshot: OnCallSnapshot, nowMs: Schema.Number, isRail: Schema.Boolean }),
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.ul.children(
			OnCallPill(h, {
				status: onCallStatusOf(h.props.snapshot, h.props.nowMs),
				tip: h.props.isRail ? (builder, title) => builder.attrs({ "data-rail-tip": title }) : NO_TIP,
				isRail: h.props.isRail,
			}),
		),
})

const shift = (overrides: Partial<OnCallShift> = {}): OnCallShift => ({
	scheduleName: "Checkout primary",
	userId: "user_me",
	endsAtMs: HANDOFF,
	...overrides,
})

const props = (shifts: ReadonlyArray<OnCallShift>, overrides: { nowMs?: number; isRail?: boolean } = {}) => ({
	snapshot: { userId: "user_me", viewerTimeZone: "Europe/Berlin", shifts },
	nowMs: overrides.nowMs ?? NOW,
	isRail: overrides.isRail ?? false,
})

const run = (input: typeof Host.props.Type, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				steps(yield* HtmlScene.make(Host, input))
			}),
		),
	)

/** A resolved run is a passed one: each `expect` step throws on a failed check. */
const expectScene = (input: typeof Host.props.Type, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	expect(run(input, steps)).resolves.toBeUndefined()

const DETAIL = "On call until Mon 09:00 CET, 16 Nov · Checkout primary"

describe("on-call pill", () => {
	it("on call: one row with the weekday and time, the rest in its tooltip and name", async () => {
		const pill = HtmlLocator.role("link", { name: DETAIL })
		await expectScene(props([shift()]), (s) =>
			s
				.expect(pill)
				.toHaveText("On call until Mon 09:00")
				.expect(pill)
				.toHaveAttributes({ href: "/alerts/on-call", "data-tooltip": DETAIL }),
		)
	})

	it("a handoff more than six days out reads by its date, and other schedules are counted", async () => {
		const pill = HtmlLocator.role("link", {
			name: "On call until 23 Nov, 09:00 CET · Checkout primary +1 more",
		})
		await expectScene(
			props([
				shift({ endsAtMs: HANDOFF + WEEK }),
				shift({ scheduleName: "Payments", endsAtMs: HANDOFF + 2 * WEEK }),
			]),
			(s) => s.expect(pill).toHaveText("On call until 23 Nov, 09:00"),
		)
	})

	it("not on call: says so, linking to the schedules, with no tooltip", async () => {
		const pill = HtmlLocator.role("link", { name: "Not on call" })
		await expectScene(props([shift({ userId: "user_someone" })]), (s) =>
			s
				.expect(pill)
				.toHaveAttributes({ href: "/alerts/on-call", "data-tooltip": false, "aria-current": false }),
		)
	})

	it("an org without schedules or a shift that ended show no pill", async () => {
		await expectScene(props([]), (s) => s.expect(HtmlLocator.role("link")).toBeAbsent())
		await expectScene(props([shift()], { nowMs: HANDOFF + 1 }), (s) =>
			s.expect(HtmlLocator.role("link")).toBeAbsent(),
		)
	})

	it("on the collapsed rail the pill is a badged glyph named by the detail, with the rail's tip", async () => {
		const pill = HtmlLocator.role("link", { name: DETAIL })
		await expectScene(props([shift()], { isRail: true }), (s) =>
			s
				.expect(pill)
				.toHaveText("")
				.expect(pill)
				.toHaveAttribute("data-rail-tip", DETAIL)
				.expect(Locator.attr("data-slot", "status-dot"))
				.toExist(),
		)
	})
})
