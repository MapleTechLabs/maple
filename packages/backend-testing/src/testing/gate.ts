/** A promise and the call that resolves it, as `Promise.withResolvers<void>()` (ES2024, past this package's lib). */
export const makeGate = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
	let settle = () => {}
	const promise = new Promise<void>((resolve) => {
		settle = resolve
	})
	return { promise, resolve: () => settle() }
}
