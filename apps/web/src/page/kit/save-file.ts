import { Effect } from "effect"

/** How long the object URL outlives the click: some browsers start the download after it returns. */
const REVOKE_AFTER = "10 seconds"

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
		return url
	}).pipe(
		Effect.tap((url) =>
			Effect.forkDetach(
				Effect.sleep(REVOKE_AFTER).pipe(Effect.andThen(Effect.sync(() => URL.revokeObjectURL(url)))),
			),
		),
		Effect.asVoid,
	)
