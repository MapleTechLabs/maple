import { OrgId } from "@maple/domain"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext, PageSlotBase } from "../page/contract"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { AppRoute } from "../route"
import { PushProps } from "./island"
import { beginIsland, registerIsland } from "./island-roots"
import { page } from "./pages/recommendations"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_island"),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const route = (recommendationKey: string) => AppRoute.Recommendation({ recommendationKey })

/** The page's slot as the root holds it after entering `key`. */
const entered = (key: string): PageSlotBase & { readonly model: { readonly props: unknown } } =>
	Option.getOrThrow(page.init(route(key), context, 1)).slot

const pushes = (commands: ReadonlyArray<{ readonly name: string; readonly args?: unknown }>) =>
	Arr.map(
		Arr.filter(commands, (command) => command.name === "PushNativeProps"),
		(command) => command.args,
	)

describe("native page island", () => {
	it("enters with props read from the route and the root's context", () => {
		expect(entered("rec_a").model.props).toEqual({
			recommendationKey: "rec_a",
			orgId: "org_island",
			timeZone: "UTC",
			requiresSession: isClerkAuthEnabled,
		})
	})

	it("a route change keeps the instance and hands the mounted page the new props", () => {
		const slot = entered("rec_a")
		const step = Option.getOrThrow(page.routeChanged(slot, route("rec_b"), context))
		const props = {
			recommendationKey: "rec_b",
			orgId: "org_island",
			timeZone: "UTC",
			requiresSession: isClerkAuthEnabled,
		}
		expect(step.slot.model.props).toEqual(props)
		expect(pushes(step.commands)).toEqual([{ islandKey: "Recommendation|rec_a|org_island", props }])
	})

	it("a context change hands the page props read from the same route", () => {
		const slot = entered("rec_a")
		const step = Option.getOrThrow(page.contextChanged(slot, { ...context, timeZone: "Europe/Berlin" }))
		const props = {
			recommendationKey: "rec_a",
			orgId: "org_island",
			timeZone: "Europe/Berlin",
			requiresSession: isClerkAuthEnabled,
		}
		expect(step.slot.model.props).toEqual(props)
		expect(pushes(step.commands)).toEqual([{ islandKey: "Recommendation|rec_a|org_island", props }])
	})

	it("the push reaches the mounted root, and nothing once it unmounts", async () => {
		const props = { recommendationKey: "rec_a", orgId: "org_island", timeZone: "Asia/Tokyo" }
		const push = PushProps({ islandKey: "Recommendation|rec_a|org_island", props })
		const received: Array<unknown> = []
		const release = registerIsland("Recommendation|rec_a|org_island", {
			setProps: (next: never) => received.push(next),
		})
		await Effect.runPromise(Effect.asVoid(push.effect))
		expect(received).toEqual([props])
		release()
		await Effect.runPromise(Effect.asVoid(push.effect))
		expect(received).toEqual([props])
	})

	it("a push made while the island is still mounting reaches it when it registers", async () => {
		const props = { recommendationKey: "rec_c", orgId: "org_island", timeZone: "Asia/Tokyo" }
		await Effect.runPromise(
			Effect.asVoid(PushProps({ islandKey: "Recommendation|rec_c|org_island", props }).effect),
		)
		const received: Array<unknown> = []
		const release = registerIsland("Recommendation|rec_c|org_island", {
			setProps: (next: never) => received.push(next),
		})
		expect(received).toEqual([props])
		release()
	})

	it("a mount that starts drops an older pending push, so it keeps the props it was drawn with", async () => {
		const stale = { recommendationKey: "rec_d", orgId: "org_island", timeZone: "Asia/Tokyo" }
		await Effect.runPromise(
			Effect.asVoid(PushProps({ islandKey: "Recommendation|rec_d|org_island", props: stale }).effect),
		)
		beginIsland("Recommendation|rec_d|org_island")
		const received: Array<unknown> = []
		const release = registerIsland("Recommendation|rec_d|org_island", {
			setProps: (next: never) => received.push(next),
		})
		expect(received).toEqual([])
		release()
	})
})
