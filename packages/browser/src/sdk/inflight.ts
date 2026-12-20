/**
 * Register before calling synchronous exporter or fetch hooks. A nested flush
 * waits for completion, while the caller that started the export owns its error.
 */
export function beginExport(inflight: Set<Promise<void>>): () => void {
	let complete = (): void => {}
	const pending = new Promise<void>((resolve) => {
		complete = resolve
	})
	inflight.add(pending)
	return () => {
		inflight.delete(pending)
		complete()
	}
}
