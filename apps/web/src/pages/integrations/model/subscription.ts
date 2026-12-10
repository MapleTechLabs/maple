import { Effect, Schema } from "effect"

/** The popup's document could not be written: it is already on the provider's cross-origin page. */
export class PopupDocumentError extends Schema.TaggedError<PopupDocumentError>()(
	"@maple/web/integrations/PopupDocumentError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

/** The placeholder the popup shows until the authorize URL arrives. */
const interimDocument = (label: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Connecting to ${label}</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size:13px;
    background:#fff; color:#3f3f46; }
  @media (prefers-color-scheme: dark) { body { background:#1c1917; color:#d6d3d1; } }
</style></head><body>Connecting to ${label}…</body></html>`

/**
 * A popup still open from an earlier click is reused by name; once it is on the provider's page it
 * is cross-origin and its document throws, so it keeps that page until it is sent to the new URL.
 */
export const openPopup = (name: string, features: string, label: string) =>
	Effect.sync(() => window.open("", name, features)).pipe(
		Effect.tap((popup) =>
			popup === null
				? Effect.void
				: Effect.ignore(
						Effect.try({
							try: () => {
								// oxlint-disable-next-line typescript/no-deprecated -- fills a blank popup before it navigates; nothing else writes an about:blank document.
								popup.document.write(interimDocument(label))
								popup.document.close()
							},
							catch: (cause) =>
								new PopupDocumentError({
									message: "could not write the popup's placeholder",
									cause,
								}),
						}),
					),
		),
	)
