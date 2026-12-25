/** The whole number of 1 or more that `text` spells, for `flag`. */
export const count = (flag: string, text: string): number => {
	if (!/^[1-9]\d*$/.test(text)) throw new Error(`${flag} takes a whole number of 1 or more, not "${text}"`)
	return Number(text)
}

/** Names a run's folder and files. A retry gets its own, so the log of the void run before it survives. */
export const runName = (id: string, attempt: number, retry: number) =>
	`${id}-${attempt}${retry === 0 ? "" : `-retry${retry}`}`

/** What an attempt says about the instructions. A void one says nothing, and is never a pass or a FAIL. */
export const verdictOf = (run: {
	readonly refused: string | undefined
	readonly answer: string
	readonly exitCode: number | null
	readonly checks: Readonly<Record<string, boolean>>
}) => {
	const failed = Object.entries(run.checks).flatMap(([check, ok]) => (ok ? [] : [check]))
	if (run.refused !== undefined)
		return { finished: false, passed: false, text: `VOID (repository refused: ${run.refused})` }
	// A run that a limit, a crash or the timeout cut short.
	if (run.answer === "" || run.exitCode !== 0) return { finished: false, passed: false, text: "VOID" }
	return failed.length === 0
		? { finished: true, passed: true, text: "pass" }
		: { finished: true, passed: false, text: `FAIL (${failed.join(", ")})` }
}
