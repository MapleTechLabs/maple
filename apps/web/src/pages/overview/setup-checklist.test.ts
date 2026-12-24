// Which card the setup checklist shows, and when it is still too early to say.
import * as AsyncData from "@maple/views/data/async-data"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../onboarding/model/quick-start-state"
import { checklistStateOf, exploreHref, initSetup, type SetupData } from "./Setup"

const MOUNTED = { ...initSetup("quick-start"), state: DEFAULT_QUICK_START_STATE }
const data = (patch: Partial<SetupData>): SetupData => ({
	keys: AsyncResult.initial(),
	services: AsyncData.Loading(),
	hasTraces: null,
	isPresenceUnknown: false,
	...patch,
})
const found = (...names: ReadonlyArray<string>) =>
	AsyncData.Success({ data: Arr.map(names, (serviceName) => ({ serviceName, spanCount: 1 })) })
const failed = AsyncData.Failure({ error: toLoadFailure("boom") })

describe("checklistStateOf", () => {
	it("holds the cards until the stored state and trace presence are known", () => {
		expect(checklistStateOf(null, data({}))).toBe("Hidden")
		expect(checklistStateOf(initSetup("quick-start"), data({ hasTraces: true }))).toBe("Undecided")
		expect(checklistStateOf(MOUNTED, data({}))).toBe("Undecided")
		const dismissed = { ...MOUNTED, state: { ...DEFAULT_QUICK_START_STATE, checklistDismissed: true } }
		expect(checklistStateOf(dismissed, data({}))).toBe("Hidden")
	})

	it("tells a workspace that waits for traces from one that only looks up its service", () => {
		expect(checklistStateOf(MOUNTED, data({ hasTraces: false }))).toBe("Waiting")
		expect(checklistStateOf(MOUNTED, data({ hasTraces: true }))).toBe("Undecided")
		expect(checklistStateOf(MOUNTED, data({ hasTraces: true, services: failed }))).toBe("Hidden")
		expect(checklistStateOf(MOUNTED, data({ hasTraces: true, services: found("demo-web") }))).toBe(
			"Hidden",
		)
		expect(checklistStateOf(MOUNTED, data({ services: found("checkout-api") }))).toBe("Connected")
	})

	it("lets the services decide when presence cannot say, and shows nothing when both fail", () => {
		const guess = { hasTraces: false, isPresenceUnknown: true }
		expect(checklistStateOf(MOUNTED, data(guess))).toBe("Undecided")
		expect(checklistStateOf(MOUNTED, data({ ...guess, services: found() }))).toBe("Waiting")
		expect(checklistStateOf(MOUNTED, data({ ...guess, services: failed }))).toBe("Hidden")
	})
})

it("explores every span of the first service, which may never start a trace", () => {
	expect(exploreHref(data({ services: found("checkout-api") }))).toContain("rootOnly=false")
})
