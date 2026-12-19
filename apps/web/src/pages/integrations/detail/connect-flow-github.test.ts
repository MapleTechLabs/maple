import { expect, test } from "vitest"
import { SELECTION } from "../providers/github-states"
import * as Flow from "./connect-flow"

const attempt = (mode?: "install") => Flow.clickedConnect(Flow.initDetail(), "github", true, mode).state

/** An authorization came back with accounts to choose from. */
const picking = () => Flow.receivedCallback(attempt(), "github", "success", "", SELECTION).state

test("GitHub account picker", () => {
	{
		// an authorization that found accounts ends the attempt on the picker, quietly
		const step = Flow.receivedCallback(attempt(), "github", "success", "Choose an account", SELECTION)
		expect.soft(step.effects).toEqual([])
		expect.soft(step.state.picker).toEqual({ selection: SELECTION, selecting: null })
		expect.soft(step.state.connect).toMatchObject({ active: null, isStarting: false, isClosed: false })
		// No connection yet: the card does not hear a fresh connect.
		expect.soft(step.state.connected).toEqual({})
	}
	{
		// a relayed authorization opens the same picker
		const step = Flow.receivedRelay(attempt(), "github", "success", "", SELECTION)
		expect.soft(step.state.picker.selection).toEqual(SELECTION)
		expect.soft(step.effects).toEqual([])
	}
	{
		// the popup out drops the picker; a blocked popup keeps it
		const restarted = Flow.clickedConnect(picking(), "github", true, "install").state
		const opened = Flow.succeededStart(restarted, 2)
		expect.soft(opened.state.picker.selection).toBeNull()
		expect.soft(opened.effects).toEqual([{ _tag: "Refresh", names: ["github"] }])
		expect.soft(Flow.blockedPopup(restarted, 2).state.picker.selection).toEqual(SELECTION)
		expect.soft(Flow.failedStart(restarted, 2, "x", "y").state.picker.selection).toEqual(SELECTION)
		// Another provider's popup leaves the GitHub picker alone.
		const linear = Flow.clickedConnect(picking(), "linear", true).state
		expect.soft(Flow.succeededStart(linear, 2).state.picker.selection).toEqual(SELECTION)
	}
})
