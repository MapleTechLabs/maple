/** The whole number of 1 or more that `text` spells, for `flag`. */
export const count = (flag: string, text: string): number => {
	if (!/^[1-9]\d*$/.test(text)) throw new Error(`${flag} takes a whole number of 1 or more, not "${text}"`)
	return Number(text)
}

/** Names a run's folder and files. A retry gets its own, so the log of the void run before it survives. */
export const runName = (id: string, attempt: number, retry: number) =>
	`${id}-${attempt}${retry === 0 ? "" : `-retry${retry}`}`
