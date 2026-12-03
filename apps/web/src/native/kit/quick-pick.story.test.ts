// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Story } from "@effect/ui/testing"
import { onScreenOr } from "@maple/views/ui/overlay/position"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { QuickPick, QuickPickEvents, QuickPickMessage, visibleOf } from "./QuickPick"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ITEMS = [
	{
		value: "none",
		label: "No severity",
		icon: { _tag: "Severity" as const, severity: null },
		shortcut: "0",
		keywords: "none unset clear",
	},
	{
		value: "critical",
		label: "Critical",
		icon: { _tag: "Severity" as const, severity: "critical" as const },
		shortcut: "1",
	},
	{
		value: "high",
		label: "High",
		icon: { _tag: "Severity" as const, severity: "high" as const },
		shortcut: "2",
		isDisabled: true,
	},
]

const PROPS = {
	id: "picker",
	items: ITEMS,
	current: null,
	placeholder: "Change severity…",
	hotkey: "P",
	label: "Severity",
	trigger: { _tag: "Severity" as const, value: null },
	fallbackAnchorSelector: 'a[data-issue-id="iss_1"]',
}

const press = (key: string) => QuickPickMessage.PressedInputKey({ key })

describe("quick pick", () => {
	it("a digit picks its row while nothing is typed; a disabled row's digit does nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(QuickPick, PROPS)
				s.send(press("2"))
				expect(s.current.emitted).toEqual([])
				s.send(press("1")).emitted(QuickPickEvents.Picked({ value: "critical" }))
			}),
		))

	it("typing filters by label and keywords; Enter picks the first match", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(QuickPick, PROPS)
				s.send(QuickPickMessage.ChangedQuery({ value: "unset" }))
				expect(Arr.map(visibleOf(ITEMS, s.model.query), (item) => item.value)).toEqual(["none"])
				s.send(press("Enter")).emitted(QuickPickEvents.Picked({ value: "none" }))
			}),
		))

	it("Escape closes without a pick", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(QuickPick, PROPS)
				s.send(press("Escape"))
				expect(s.current.emitted).toEqual([QuickPickEvents.Closed()])
				s.emitted(QuickPickEvents.Closed())
			}),
		))
})

describe("quick pick anchor", () => {
	const shown = { name: "trigger", getClientRects: () => ({ length: 1 }) }
	const hidden = { name: "trigger", getClientRects: () => ({ length: 0 }) }
	const row = { name: "row", getClientRects: () => ({ length: 1 }) }

	it("a hidden trigger anchors the popover on the row, a shown one on itself", () => {
		expect(onScreenOr(shown, () => row)?.name).toBe("trigger")
		expect(onScreenOr(hidden, () => row)?.name).toBe("row")
	})
})
