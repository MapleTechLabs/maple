/**
 * Detach synchronously, but let every caller await the same final flush.
 * Publish its promise first because detach hooks can themselves call shutdown.
 */
export function onceTeardown<Args extends unknown[]>(
	start: (pending: Promise<void>, ...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
	let pending: Promise<void> | undefined
	return (...args) => {
		if (!pending) {
			let finish!: (result: Promise<void>) => void
			pending = new Promise<void>((resolve) => (finish = resolve))
			finish(start(pending, ...args))
		}
		return pending
	}
}
