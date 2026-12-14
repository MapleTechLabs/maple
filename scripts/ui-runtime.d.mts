export function checkStyle<T>(
	value: T,
	kind: "class" | "style" | "attrs" | "options" | "property",
	target: string,
	site: string,
	onTestFinished?: (callback: () => void) => void,
): T

export function observeStyles(root: Element, report: (message: string) => void): () => void
