import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { fetchPreviewState, hasActivePreviewRun, previewStateOf } from "./pr-state.ts"

describe("previewStateOf", () => {
	test("an open PR keeps its preview only while it carries the label", () => {
		expect(previewStateOf({ state: "open", labels: [{ name: "bug" }, { name: "preview" }] })).toBe("live")
		expect(previewStateOf({ state: "open", labels: [{ name: "preview:web" }] })).toBe("live")
		expect(previewStateOf({ state: "open", labels: [{ name: "preview:collector" }] })).toBe("retired")
		expect(previewStateOf({ state: "open", labels: [] })).toBe("retired")
	})

	test("a closed PR is retired even if the label is still on it", () => {
		expect(previewStateOf({ state: "closed", labels: [{ name: "preview" }] })).toBe("retired")
	})

	test("an unrecognised payload is unknown, so nothing is deleted", () => {
		expect(previewStateOf({})).toBe("unknown")
		expect(previewStateOf({ state: "draft", labels: [{ name: "preview" }] })).toBe("unknown")
	})
})

describe("GitHub answers the guards cannot read", () => {
	const env = { repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN }
	// One fresh answer per request: the run guard asks once per run status.
	const answer = (body: unknown) =>
		spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json(body))
			.mockResolvedValueOnce(Response.json(body))

	beforeEach(() => {
		process.env.GITHUB_REPOSITORY = "acme/repo"
		process.env.GITHUB_TOKEN = "token"
	})
	const restore = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
	afterEach(() => {
		restore("GITHUB_REPOSITORY", env.repo)
		restore("GITHUB_TOKEN", env.token)
	})

	test("a run list that is not a list keeps the active-run guard up", async () => {
		const fetchSpy = answer({ workflow_runs: { total: 1 } })
		expect(await hasActivePreviewRun("12")).toBe("unknown")
		fetchSpy.mockRestore()
	})

	test("a run whose pull requests are not a list keeps the guard up", async () => {
		const fetchSpy = answer({ workflow_runs: [{ pull_requests: "12" }] })
		expect(await hasActivePreviewRun("12")).toBe("unknown")
		fetchSpy.mockRestore()
	})

	test("an answer without a run list keeps the guard up", async () => {
		const fetchSpy = answer({ total_count: 0 })
		expect(await hasActivePreviewRun("12")).toBe("unknown")
		fetchSpy.mockRestore()
	})

	test("an empty run list is a clear answer", async () => {
		const fetchSpy = answer({ total_count: 0, workflow_runs: [] })
		expect(await hasActivePreviewRun("12")).toBe(false)
		fetchSpy.mockRestore()
	})

	test("a null run or pull request entry keeps the guard up", async () => {
		const runSpy = answer({ workflow_runs: [null] })
		expect(await hasActivePreviewRun("12")).toBe("unknown")
		runSpy.mockRestore()
		const pullSpy = answer({ workflow_runs: [{ pull_requests: [null] }] })
		expect(await hasActivePreviewRun("12")).toBe("unknown")
		pullSpy.mockRestore()
	})

	test("an open PR with a null label entry is unknown, not retired", async () => {
		const fetchSpy = answer({ state: "open", labels: [null] })
		expect(await fetchPreviewState("12")).toBe("unknown")
		fetchSpy.mockRestore()
	})

	test("an open PR with unreadable labels is unknown, not retired", async () => {
		const fetchSpy = answer({ state: "open", labels: "preview" })
		expect(await fetchPreviewState("12")).toBe("unknown")
		fetchSpy.mockRestore()
	})
})
