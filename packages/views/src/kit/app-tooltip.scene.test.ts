// @effect-diagnostics experimentalApiUsage:off
// The app tooltip (Effect UI): one host serves every `tooltipTrigger` on the page, as the Foldkit
// host's scene tests (`../ui/tooltip-host.scene.test.ts`) check it.
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import { AppTooltip, WaitCloseGrace, WaitOpenDelay, WaitWarmWindow } from "./AppTooltip"
import { AppTooltipMessage } from "./AppTooltipEvents"
import { MountTooltip } from "./Tooltip"

const TRIGGERS = "app-tooltip-triggers"
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const shown = (text: string, extra: Partial<{ title: string; isGrouped: boolean }> = {}) => ({
	text,
	isIconButton: false,
	side: "top" as const,
	...extra,
})
const entered = (
	triggerId: string,
	text: string,
	extra: Partial<{ title: string; isGrouped: boolean }> = {},
) => AppTooltipMessage.EnteredTrigger({ triggerId, shown: shown(text, extra) })

/** The popup's portal Mount, anchored to `triggerId`. */
const mount = (triggerId: string) =>
	MountTooltip({ id: "tooltip", open: true, triggerId, side: "top", align: "center", sideOffset: 4 })

const popup = Locator.attr("data-slot", "tooltip-popup")

describe("app tooltip", () => {
	it("resting on a trigger waits the delay, then opens with that trigger's text", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AppTooltip, {})
				s.subscription(TRIGGERS, entered("copy", "Copy issue ID"))
					.expect(popup)
					.toBeAbsent()
					.resolve(WaitOpenDelay, AppTooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount("copy"))
					.expect(Locator.text("Copy issue ID"))
					.toExist()
			}),
		))

	it("a titled trigger opens with its title over the description", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AppTooltip, {})
				s.subscription(TRIGGERS, entered("prs", "Linked as fixes.", { title: "2 pull requests" }))
					.resolve(WaitOpenDelay, AppTooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount("prs"))
					.expect(Locator.text("2 pull requests"))
					.toExist()
					.expect(Locator.text("Linked as fixes."))
					.toExist()
			}),
		))

	it("moving to another trigger while open re-anchors at once; leaving warms the next one", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AppTooltip, {})
				s.subscription(TRIGGERS, entered("a", "First"))
					.resolve(WaitOpenDelay, AppTooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount("a"))
					.subscription(TRIGGERS, entered("b", "Second"))
					.expectMount(mount("b"))
					.expect(Locator.text("Second"))
					.toExist()
					.subscription(TRIGGERS, AppTooltipMessage.LeftTrigger({ triggerId: "b" }))
					.keepPending(WaitWarmWindow)
					.subscription(TRIGGERS, entered("c", "Third"))
					.expectMount(mount("c"))
					.expect(popup)
					.toHaveAttribute("data-open", "")
					.expect(Locator.text("Third"))
					.toExist()
					.resolve(WaitWarmWindow, AppTooltipMessage.ElapsedWarmWindow({ generation: 1 }))
			}),
		))

	it("a press on the trigger closes it; another trigger's leave does not", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AppTooltip, {})
				s.subscription(TRIGGERS, entered("a", "First"))
					.resolve(WaitOpenDelay, AppTooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount("a"))
					.subscription(TRIGGERS, AppTooltipMessage.LeftTrigger({ triggerId: "other" }))
					.expect(popup)
					.toHaveAttribute("data-open", "")
					.subscription(TRIGGERS, AppTooltipMessage.PressedTrigger({ triggerId: "a" }))
					.expect(popup)
					.toBeAbsent()
			}),
		))

	it("a grouped trigger waits the grace before closing, and a neighbour takes it over", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AppTooltip, {})
				s.subscription(TRIGGERS, entered("d1", "Monday", { isGrouped: true }))
					.resolve(WaitOpenDelay, AppTooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount("d1"))
					.subscription(TRIGGERS, AppTooltipMessage.LeftTrigger({ triggerId: "d1" }))
					.keepPending(WaitCloseGrace)
					.expect(popup)
					.toHaveAttribute("data-open", "")
					.subscription(TRIGGERS, entered("d2", "Tuesday", { isGrouped: true }))
					.expectMount(mount("d2"))
					.expect(Locator.text("Tuesday"))
					.toExist()
					// The grace that ran out after the neighbour took over closes nothing.
					.resolve(WaitCloseGrace, AppTooltipMessage.ElapsedCloseGrace({ generation: 2 }))
					.expect(popup)
					.toHaveAttribute("data-open", "")
			}),
		))
})
