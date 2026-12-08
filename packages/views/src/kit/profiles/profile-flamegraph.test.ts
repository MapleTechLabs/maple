// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { layoutFlame } from "../../profiles/flame-geometry"
import { profileTree, scopedStacks } from "../../profiles/profile-tree"
import {
	MountFlameChart,
	ProfileFlamegraph,
	ProfileFlamegraphEvents,
	ProfileFlamegraphMessage,
	type ProfileFlamegraphProps,
} from "./ProfileFlamegraph"

// What the profile flame chart's reports, the header's controls and a new profile do.

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const STACKS = [
	{
		frames: ["main", "handle", "node_modules/pg/query"],
		files: ["/app/src/main.ts", "/app/src/handle.ts", "/app/node_modules/pg/lib/query.js"],
		lines: [1, 20, 300],
		value: 60_000_000,
	},
	{
		frames: ["main", "handle", "render"],
		files: ["/app/src/main.ts", "/app/src/handle.ts", "/app/src/render.ts"],
		lines: [1, 20, 0],
		value: 30_000_000,
	},
	{ frames: ["main", "(idle)"], files: ["/app/src/main.ts", ""], lines: [1, 0], value: 10_000_000 },
]
const INPUT = { stacks: STACKS, totalValue: 100_000_000 }

/** The id the tree gives each frame, by its name. */
const FRAME_IDS = new Map(
	Array.from(layoutFlame(profileTree(scopedStacks(INPUT, "all"))).byId.values(), (frame) => [
		frame.node.name,
		frame.node.id,
	]),
)
const idOf = (name: string): string => FRAME_IDS.get(name) ?? ""

const PROPS: ProfileFlamegraphProps = {
	id: "profile",
	input: INPUT,
	unit: "nanoseconds",
	scope: "all",
	maxRows: 14,
	isCompact: true,
}

const { role } = HtmlLocator
const chart = Locator.attr("role", "application")

/** A chart mounted with its canvas Mount acknowledged. */
const chartAt = (props: ProfileFlamegraphProps = PROPS) =>
	Effect.map(HtmlScene.make(ProfileFlamegraph, props), (s) =>
		s.expectMount(MountFlameChart({ chartId: props.id, maxRows: props.maxRows ?? 22 })),
	)

describe("profile flame graph", () => {
	it("a frame the chart selects shows its source and its share of the profile and its caller", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* chartAt()
				s.expect(Locator.text("Of profile"))
					.toBeAbsent()
					.mounted(
						MountFlameChart,
						ProfileFlamegraphMessage.SelectedFrame({ nodeId: idOf("render") }),
					)
					.expect(Locator.text("/app/src/render.ts"))
					.toExist()
					.expect(Locator.text("Of profile"))
					.toExist()
					.expect(Locator.text("Of its caller"))
					.toExist()
					.mounted(MountFlameChart, ProfileFlamegraphMessage.SelectedFrame({ nodeId: null }))
					.expect(Locator.text("Of profile"))
					.toBeAbsent()
			}),
		))

	it("a zoomed chart offers Reset, which tells the canvas to go back to the whole profile", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* chartAt()
				const revision = () => s.get(chart).attrs?.["data-flame-revision"]
				s.mounted(MountFlameChart, ProfileFlamegraphMessage.ChangedZoom({ isZoomed: true }))
				const before = revision()
				s.click(role("button", { name: "Reset zoom" }))
				expect(revision()).not.toBe(before)
				s.mounted(MountFlameChart, ProfileFlamegraphMessage.ChangedZoom({ isZoomed: false }))
					.expect(role("button", { name: "Reset zoom" }))
					.toBeAbsent()
			}),
		))

	it("searching shows the share of the profile that matches; clearing it hides the share", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* chartAt()
				s.type(role("searchbox"), "handle")
					.expect(Locator.text("90% matches"))
					.toExist()
					.click(role("button", { name: "Clear filter" }))
					.expect(Locator.text("matches"))
					.toBeAbsent()
			}),
		))

	it("picking the other scope asks the caller for it; the current one asks nothing", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* chartAt()
				s.click(role("button", { name: "Own code" }))
					.emitted(ProfileFlamegraphEvents.RequestedScope({ scope: "app" }))
					.click(role("button", { name: "All frames" }))
					.check((current) => expect(current.emitted).toEqual([]))
			}),
		))

	it("a new profile goes back to the whole profile, keeping nothing searched or selected", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* chartAt({ ...PROPS, profileKey: "a" })
				s.type(role("searchbox"), "handle")
					.mounted(
						MountFlameChart,
						ProfileFlamegraphMessage.SelectedFrame({ nodeId: idOf("render") }),
					)
					.props({ ...PROPS, profileKey: "b" })
					.subscription(
						`ProfileFlamegraphProfile:${JSON.stringify("b")}`,
						ProfileFlamegraphMessage.ChangedProfile({ profileKey: "b" }),
					)
					.expect(Locator.text("matches"))
					.toBeAbsent()
					.expect(Locator.text("Of profile"))
					.toBeAbsent()
			}),
		))
})
