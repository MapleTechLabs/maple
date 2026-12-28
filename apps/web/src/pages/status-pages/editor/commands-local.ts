/** The editor's Commands that touch no API: the clock, the org key, the preview's pause, focus and files. */
import { Command, Component } from "effect/ui"
import { HtmlFiles } from "effect/ui/html"
import { StatusPagePreviewParams } from "@maple/domain/http/v2"
import { statusPageOrgKey } from "@maple/domain/status-page"
import { Clock, Duration, Effect, Schema } from "effect"
import { trackProduct } from "../../../data/analytics"
import { BrandingField } from "../model/shared/form"
import { UptimeMonitorKind } from "@maple/primitives"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { MonitorsTag } from "../../../queries/alerts-core"
import { StatusPageCustomDomainTag, StatusPagesTag } from "../../../queries/status-pages"
import { clickFileInput } from "../../../kit/ImageDropzone"
import { previewPage } from "../api"
import { EditorMessage as Msg, PickedFile } from "./messages"

/** How long the preview waits after the last change before it reads the monitors' history again. */
export const PREVIEW_DEBOUNCE_MS = 400

/** The clock; only the newest reading matters. */
export const ReadEditorClock = Command.make("statusPageEditor/ReadClock", { mode: "switch" }, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** The org's address key (`statusPageOrgKey`, a SHA-256 digest), off the update path. */
export const ComputeEditorOrgKey = Command.make(
	"statusPageEditor/ComputeOrgKey",
	{ args: { orgId: Schema.String } },
	({ orgId }) => Effect.map(statusPageOrgKey(orgId), (orgKey) => Msg.ComputedOrgKey({ orgKey })),
)

export const WaitEditorPreview = Command.make(
	"statusPageEditor/WaitPreview",
	{ args: { generation: Schema.Number }, mode: "switch" },
	({ generation }) =>
		Effect.as(
			Effect.sleep(Duration.millis(PREVIEW_DEBOUNCE_MS)),
			Msg.ElapsedPreviewDebounce({ generation }),
		),
)

/** The public page in a new tab: a menu item has no `<a>` to carry `target="_blank"`. */
export const OpenPublicPage = Command.make(
	"statusPageEditor/OpenPublicPage",
	{ args: { url: Schema.String } },
	({ url }) =>
		Effect.sync(() => {
			window.open(url, "_blank", "noopener,noreferrer")
			return Component.noop
		}),
)

/** Focus on a control once the view redraws (a closed component's row, a moved grip). */
export const FocusEditorElement = Command.make(
	"statusPageEditor/Focus",
	{ args: { id: Schema.String }, mode: "switch" },
	({ id }) =>
		Effect.sync(() => {
			document.getElementById(id)?.focus()
			return Component.noop
		}),
)

const FOCUSABLE =
	"input:not([disabled]),textarea:not([disabled]),select:not([disabled]),button:not([disabled])"

/**
 * Scrolls a field into view once its section is on screen, then focuses it, or its first control
 * when the id is on a wrapper. A read-only (disabled) field is only scrolled to.
 */
export const RevealEditorField = Command.make(
	"statusPageEditor/RevealField",
	{ args: { id: Schema.String } },
	({ id }) =>
		Effect.sleep(Duration.millis(16)).pipe(
			Effect.andThen(
				Effect.sync(() => {
					const element = document.getElementById(id)
					element?.scrollIntoView({ block: "center" })
					const control = element?.matches(FOCUSABLE) ? element : element?.querySelector(FOCUSABLE)
					if (control instanceof HTMLElement) control.focus({ preventScroll: true })
					return Component.noop
				}),
			),
		),
)

/** The hidden file input of a logo or favicon field. */
export const brandingFieldId = (field: BrandingField): string => `status-page-${field}`
export const brandingInputId = (field: BrandingField): string => `${brandingFieldId(field)}-file`

export const PickBrandingImage = Command.make(
	"statusPageEditor/PickBrandingImage",
	{ args: { field: BrandingField } },
	({ field }) => Effect.as(clickFileInput(brandingInputId(field)), Component.noop),
)

/** Reads a picked logo or favicon as the `data:` URL the page stores. */
export const ReadBrandingImage = Command.make(
	"statusPageEditor/ReadBrandingImage",
	{ args: { field: BrandingField, read: Schema.Number, file: PickedFile } },
	({ field, read, file }) =>
		HtmlFiles.readAsDataUrl(file).pipe(
			Effect.map((dataUrl) => Msg.CompletedReadBrandingImage({ field, read, dataUrl })),
			Effect.orElseSucceed(() => Msg.CompletedReadBrandingImage({ field, read, dataUrl: null })),
		),
)

/** The snapshot the saved page would publish, with its monitors' real history; writes nothing. */
export class FetchEditorPreview extends Command.Service<FetchEditorPreview>()("statusPageEditor/Preview", {
	args: { generation: Schema.Number, draft: StatusPagePreviewParams },
	success: Msg,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ generation, draft }) =>
					previewPage(draft).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (snapshot) =>
								Msg.SucceededFetchPreview({ generation, draft, snapshot }),
							onFailure: () => Msg.FailedFetchPreview({ generation }),
						}),
					),
		),
	)
}

/** Try again: every read of the page and the monitors. */
export class RetryEditorReads extends Command.Service<RetryEditorReads>()("statusPageEditor/Retry", {
	mode: "switch",
	invalidates: () => [StatusPagesTag, MonitorsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the page's parts again after a write: its revision, components, incidents and domain. */
export class RefreshEditorReads extends Command.Service<RefreshEditorReads>()("statusPageEditor/Refresh", {
	mode: "switch",
	invalidates: () => [StatusPagesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the custom domain alone again, while its DNS or certificate is still to come. */
export class RefreshEditorCustomDomain extends Command.Service<RefreshEditorCustomDomain>()(
	"statusPageEditor/RefreshCustomDomain",
	{ mode: "switch", invalidates: () => [StatusPageCustomDomainTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A monitor created from Add monitors is the `uptime_monitor_created` product event. */
export class TrackEditorMonitorCreated extends Command.Service<TrackEditorMonitorCreated>()(
	"statusPageEditor/TrackMonitorCreated",
	{ args: { kind: UptimeMonitorKind } },
) {
	static readonly layer = this.toLayer(({ kind }) => trackProduct("uptime_monitor_created", { kind }))
}
