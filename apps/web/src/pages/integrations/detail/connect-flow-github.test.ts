import { describe, expect, test } from "vitest"
import { SELECTION } from "../providers/github-states"
import * as Flow from "./connect-flow"

const attempt = (mode?: "install") => Flow.clickedConnect(Flow.initDetail(), "github", true, mode).state

/** An authorization came back with accounts to choose from. */
const picking = () => Flow.receivedCallback(attempt(), "github", "success", "", SELECTION).state

describe("GitHub account picker", () => {
	test("an authorization that found accounts ends the attempt on the picker, quietly", () => {
		const step = Flow.receivedCallback(attempt(), "github", "success", "Choose an account", SELECTION)
		expect(step.effects).toEqual([])
		expect(step.state.picker).toEqual({ selection: SELECTION, selecting: null })
		expect(step.state.connect).toMatchObject({ active: null, isStarting: false, isClosed: false })
		// No connection yet: the card does not hear a fresh connect.
		expect(step.state.connected).toEqual({})
	})

	test("a relayed authorization opens the same picker", () => {
		const step = Flow.receivedRelay(attempt(), "github", "success", "", SELECTION)
		expect(step.state.picker.selection).toEqual(SELECTION)
		expect(step.effects).toEqual([])
	})

	test("the popup out drops the picker; a blocked popup keeps it", () => {
		const restarted = Flow.clickedConnect(picking(), "github", true, "install").state
		const opened = Flow.succeededStart(restarted, 2)
		expect(opened.state.picker.selection).toBeNull()
		expect(opened.effects).toEqual([{ _tag: "Refresh", names: ["github"] }])
		expect(Flow.blockedPopup(restarted, 2).state.picker.selection).toEqual(SELECTION)
		expect(Flow.failedStart(restarted, 2, "x", "y").state.picker.selection).toEqual(SELECTION)
		// Another provider's popup leaves the GitHub picker alone.
		const linear = Flow.clickedConnect(picking(), "linear", true).state
		expect(Flow.succeededStart(linear, 2).state.picker.selection).toEqual(SELECTION)
	})
})
