import { Effect } from "effect"

/** Hands the viewer a file to save: `contents` as `name`, through a temporary anchor. */
export const saveFile = (name: string, contents: string, type: string) =>
	Effect.sync(() => {
		const url = URL.createObjectURL(new Blob([contents], { type }))
		const anchor = document.createElement("a")
		anchor.href = url
		anchor.download = name
		document.body.appendChild(anchor)
		anchor.click()
		document.body.removeChild(anchor)
		URL.revokeObjectURL(url)
	})
