// GitHub's part of the connect flow: the account picker an authorization opens, the choice in flight
// that blocks every new connect, and the popup that replaces the picker once it is out.
import { toLoadFailure } from "@maple/views/data/load-failure"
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

	test("the return this page was opened with brings its accounts too", () => {
		const step = Flow.completedOAuthReturn(Flow.initDetail(), {
			provider: "github",
			connector: null,
			status: "success",
			message: "",
			chat: null,
			isHandedOff: false,
			github: SELECTION,
		})
		expect(step.state.picker.selection).toEqual(SELECTION)
	})

	test("a success with no accounts is a plain connect", () => {
		const step = Flow.receivedCallback(attempt(), "github", "success", "", undefined)
		expect(step.state.picker.selection).toBeNull()
		expect(step.effects).toContainEqual({
			_tag: "Toast",
			type: "success",
			title: "GitHub connected",
			description: "",
		})
	})

	test("an account's Connect selects it once, and only an offered one", () => {
		const step = Flow.clickedInstallation(picking(), "102")
		expect(step.effects).toEqual([
			{ _tag: "SelectInstallation", state: "selection-1", installationId: "102" },
		])
		expect(step.state.picker.selecting).toBe("102")
		expect(Flow.clickedInstallation(step.state, "101").effects).toEqual([])
		expect(Flow.clickedInstallation(picking(), "999").effects).toEqual([])
		expect(Flow.clickedInstallation(Flow.initDetail(), "101").effects).toEqual([])
	})

	test("a choice in flight blocks a new connect, the install page's too", () => {
		const selecting = Flow.clickedInstallation(picking(), "101").state
		expect(Flow.clickedConnect(selecting, "github", true).state).toBe(selecting)
		expect(Flow.clickedConnect(selecting, "github", true, "install").state).toBe(selecting)
		// Another provider's connect would race it as well.
		expect(Flow.clickedConnect(selecting, "linear", true).state).toBe(selecting)
		// The picker alone, nothing in flight, lets a new attempt start.
		expect(Flow.clickedConnect(picking(), "github", true).state.connect.active).not.toBeNull()
	})

	test("the install page is its own attempt mode", () => {
		expect(attempt("install").connect.active).toEqual({
			provider: "github",
			attempt: 1,
			githubMode: "install",
		})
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

	test("a connected choice closes the picker, tracks, toasts and re-reads", () => {
		const selecting = Flow.clickedInstallation(picking(), "101").state
		const done = Flow.completedInstallation(selecting, "selection-1", "101", null)
		expect(done.state.picker).toEqual({ selection: null, selecting: null })
		expect(done.state.connected).toEqual({ github: 1 })
		expect(done.effects).toEqual([
			{ _tag: "Track", event: "integration_connected", provider: "github" },
			{ _tag: "Toast", type: "success", title: "GitHub connected", description: "" },
			{ _tag: "Refresh", names: ["github"] },
		])
	})

	test("a failed choice closes the picker and says how to retry", () => {
		const failure = toLoadFailure(new Error("Taken."))
		const selecting = Flow.clickedInstallation(picking(), "101").state
		const done = Flow.completedInstallation(selecting, "selection-1", "101", failure)
		expect(done.state.picker).toEqual({ selection: null, selecting: null })
		expect(done.effects).toEqual([
			{
				_tag: "Toast",
				type: "error",
				title: "Couldn't connect GitHub",
				description: `${failure.message} Click Connect GitHub to retry.`,
			},
		])
	})

	test("an answer for another selection or account is ignored", () => {
		const selecting = Flow.clickedInstallation(picking(), "101").state
		expect(Flow.completedInstallation(selecting, "selection-old", "101", null)).toEqual({
			state: selecting,
			effects: [],
		})
		expect(Flow.completedInstallation(selecting, "selection-1", "102", null)).toEqual({
			state: selecting,
			effects: [],
		})
	})

	test("a GitHub error ends the attempt and leaves the picker as it was", () => {
		const step = Flow.receivedCallback(attempt(), "github", "error", "Denied")
		expect(step.state.connect.active).toBeNull()
		expect(step.effects).toEqual([{ _tag: "Toast", type: "error", title: "Denied", description: "" }])
	})
})
