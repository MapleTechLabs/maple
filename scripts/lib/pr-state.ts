/**
 * The preview-state gate shared by the preview orphan sweeps (cleanup-preview-orphans.yml).
 *
 * Auth: GITHUB_REPOSITORY + GITHUB_TOKEN/GH_TOKEN.
 */
import { allRecords, arrayField, isMalformedArrayField, numberField, stringField } from "./json-shape"

/** `live`: open with a preview label. `retired`: closed, or open without one. */
export type PreviewState = "live" | "retired" | "unknown"

/** `preview` is the full stack, `preview:web` the Workers alone (deploy-pr-preview.yml). */
export const PREVIEW_LABELS: ReadonlySet<string> = new Set(["preview", "preview:web"])

export const hasPrStateCredentials = (): boolean =>
	Boolean(
		process.env.GITHUB_REPOSITORY?.trim() && (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN)?.trim(),
	)

/** An open PR that lost its label is retired too: a cancelled teardown leaves its stage up. */
export const previewStateOf = (pull: {
	state?: string
	labels?: ReadonlyArray<{ name?: string }>
}): PreviewState => {
	if (pull.state === "closed") return "retired"
	if (pull.state !== "open") return "unknown"
	return pull.labels?.some((label) => label.name !== undefined && PREVIEW_LABELS.has(label.name))
		? "live"
		: "retired"
}

/**
 * Whether a preview deploy run for this PR is queued or running, so a sweep never destroys a
 * stage that a restored label is redeploying. "unknown" when the API call fails.
 */
export const hasActivePreviewRun = async (prNumber: string): Promise<boolean | "unknown"> => {
	const repo = process.env.GITHUB_REPOSITORY?.trim()
	const token = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN)?.trim()
	if (!repo || !token) return "unknown"
	try {
		for (const status of ["queued", "in_progress"]) {
			const response = await fetch(
				`https://api.github.com/repos/${repo}/actions/workflows/deploy-pr-preview.yml/runs?status=${status}&per_page=100`,
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/vnd.github+json",
						"X-GitHub-Api-Version": "2022-11-28",
					},
				},
			)
			if (!response.ok) {
				console.log(`⚠ Could not list ${status} preview runs (HTTP ${response.status})`)
				return "unknown"
			}
			const body: unknown = await response.json()
			// GitHub always lists `workflow_runs`; an answer without a readable list must not clear the guard.
			const runs = arrayField(body, "workflow_runs")
			if (runs === undefined || !allRecords(runs)) return "unknown"
			const unreadablePulls = (run: unknown) =>
				isMalformedArrayField(run, "pull_requests") ||
				!allRecords(arrayField(run, "pull_requests") ?? [])
			if (runs.some(unreadablePulls)) return "unknown"
			const forThisPull = (pull: unknown) => String(numberField(pull, "number")) === prNumber
			if (runs.some((run) => arrayField(run, "pull_requests")?.some(forThisPull))) {
				return true
			}
		}
		return false
	} catch (error) {
		console.log(
			`⚠ Could not list preview runs (${error instanceof Error ? error.message : String(error)})`,
		)
		return "unknown"
	}
}

/**
 * Preview state via the GitHub REST API. Returns "unknown" when the API call
 * fails; callers must treat "unknown" as "don't delete", never as "retired".
 */
export const fetchPreviewState = async (prNumber: string): Promise<PreviewState> => {
	const repo = process.env.GITHUB_REPOSITORY?.trim()
	const token = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN)?.trim()
	if (!repo || !token) return "unknown"
	try {
		const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		})
		if (!response.ok) {
			console.log(`⚠ Could not look up PR #${prNumber} state (HTTP ${response.status})`)
			return "unknown"
		}
		const pull: unknown = await response.json()
		// Unreadable labels could make an open PR look retired, and "retired" lets a preview be deleted.
		if (isMalformedArrayField(pull, "labels") || !allRecords(arrayField(pull, "labels") ?? []))
			return "unknown"
		const state = stringField(pull, "state")
		const labels = (arrayField(pull, "labels") ?? []).map((label) => {
			const name = stringField(label, "name")
			return name === undefined ? {} : { name }
		})
		return previewStateOf(state === undefined ? { labels } : { state, labels })
	} catch (error) {
		console.log(
			`⚠ Could not look up PR #${prNumber} state (${error instanceof Error ? error.message : String(error)})`,
		)
		return "unknown"
	}
}
