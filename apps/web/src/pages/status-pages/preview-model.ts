/** The live preview's data, framework-free: the snapshot it draws, its example states and the frame's document. */
import { UptimeMonitorId } from "@maple/domain"
import type { StatusPagePreviewParams, V2StatusPageIncident } from "@maple/domain/http/v2"
import {
	isActiveIncident,
	isListedIncident as isListedSnapshotIncident,
	StatusPageDayBar,
	type StatusPagePublicSnapshot,
	type StatusPageSnapshotIncident,
	type StatusPageTheme,
} from "@maple/domain/status-page"
import { type PreviewComponent, previewSnapshot, renderPage } from "@maple/status-page"
import { Number as Num, Option, Schema, Stream, Array as Arr, String as Str } from "effect"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { SCROLL_MESSAGE, SCROLL_NAME_PREFIX } from "./preview-frame-element"

// The live preview: the public renderer's page in a sandboxed frame, with the monitors' real
// history, and in the editor a click on a component or incident posted back to open it.

/** The scheme the preview shows an Auto page in; the page itself follows each visitor. */
export const PreviewScheme = Schema.Literals(["light", "dark"])
export type PreviewScheme = typeof PreviewScheme.Type

/** Each monitor's daily bars as the preview endpoint last read them. */
export const PreviewHistory = Schema.Array(
	Schema.Struct({ monitorId: UptimeMonitorId, days: Schema.Array(StatusPageDayBar) }),
)
export type PreviewHistory = typeof PreviewHistory.Type

/** The preview answers one component per one sent, in order: pair them back up by monitor. */
export const historyFrom = (
	sent: StatusPagePreviewParams,
	snapshot: StatusPagePublicSnapshot,
): PreviewHistory =>
	Arr.flatMap(sent.components, (component, index) => {
		const days = snapshot.components[index]?.days ?? []
		return component.monitor_id === null || component.monitor_id === undefined || days.length === 0
			? []
			: [{ monitorId: component.monitor_id, days }]
	})

export const daysOf = (history: PreviewHistory, monitorId: UptimeMonitorId | null) =>
	monitorId === null
		? undefined
		: Option.getOrUndefined(
				Option.map(
					Arr.findFirst(history, (entry) => entry.monitorId === monitorId),
					(entry) => entry.days,
				),
			)

/**
 * A saved component's bars: the ones the page serves, or, with another monitor picked, those up to
 * yesterday and the new monitor's today. `read` alone when the page serves none.
 */
export const daysWithHistory = (
	served: ReadonlyArray<StatusPageDayBar>,
	read: ReadonlyArray<StatusPageDayBar>,
	isMonitorChanged: boolean,
): ReadonlyArray<StatusPageDayBar> =>
	served.length === 0 || served.at(-1)?.day !== read.at(-1)?.day
		? read
		: isMonitorChanged
			? [...served.slice(0, -1), ...read.slice(-1)]
			: served

/** Auto pages preview in the picked scheme, with the overrides Auto ignores left out. */
export const previewTheme = (theme: StatusPageTheme, scheme: PreviewScheme): StatusPageTheme =>
	theme.appearance === "auto"
		? { ...theme, appearance: scheme, background: null, text: null, card: null, border: null }
		: theme

/** The width the preview is drawn at: the whole column, or a phone. */
export const PreviewWidth = Schema.Literals(["desktop", "mobile"])
export type PreviewWidth = typeof PreviewWidth.Type

/** What the preview shows: the page as it is now, or a state it is not in, to check how it reads. */
export const PreviewState = Schema.Literals(["live", "operational", "outage", "maintenance"])
export type PreviewState = typeof PreviewState.Type

const exampleIncident = (
	state: "outage" | "maintenance",
	nowMs: number,
	componentIds: ReadonlyArray<string>,
): StatusPageSnapshotIncident => {
	const startedAt = Num.subtract(nowMs, Num.multiply(25, 60_000))
	const isOutage = state === "outage"
	return {
		id: "preview-example",
		kind: isOutage ? "incident" : "maintenance",
		title: isOutage ? "Example incident" : "Example maintenance",
		impact: isOutage ? "critical" : "none",
		status: isOutage ? "investigating" : "in_progress",
		startedAt,
		resolvedAt: null,
		scheduledStart: isOutage ? null : startedAt,
		scheduledEnd: isOutage ? null : Num.sum(nowMs, Num.multiply(95, 60_000)),
		componentIds,
		openedByOverlayEntryId: null,
		updates: [
			{
				id: "preview-example-update",
				status: isOutage ? "investigating" : "in_progress",
				body: isOutage
					? "This is how an incident reads to visitors. Nothing was posted."
					: "This is how maintenance reads to visitors. Nothing was scheduled.",
				at: startedAt,
				source: "dashboard",
				overlayEntryId: null,
			},
		],
	}
}

/**
 * The components and incidents the preview draws for a state. `live` passes them through; the
 * others clear what is open and, for an outage or maintenance, add an example on the first component.
 */
export const simulatePreview = (
	state: PreviewState,
	input: Readonly<{
		components: ReadonlyArray<PreviewComponent>
		incidents: ReadonlyArray<StatusPageSnapshotIncident>
		nowMs: number
	}>,
): Readonly<{
	components: ReadonlyArray<PreviewComponent>
	incidents: ReadonlyArray<StatusPageSnapshotIncident>
}> => {
	if (state === "live") return { components: input.components, incidents: input.incidents }
	const components = Arr.map(input.components, (component) => ({
		...component,
		monitorStatus: component.monitorStatus === "down" ? "up" : component.monitorStatus,
		manualStatus: null,
	}))
	const settled = Arr.filter(input.incidents, (incident) => !isActiveIncident(incident))
	return {
		components,
		incidents:
			state === "operational"
				? settled
				: [
						exampleIncident(
							state,
							input.nowMs,
							Arr.map(Arr.take(input.components, 1), (component) => component.id),
						),
						...settled,
					],
	}
}

/**
 * A built snapshot as it would read in `state`, in `scheme` for an Auto page: the in-app viewer's
 * counterpart of `simulatePreview`, from the components' saved status rather than the editor's reads.
 */
export const simulateSnapshot = (
	snapshot: StatusPagePublicSnapshot,
	state: PreviewState,
	scheme: PreviewScheme,
): StatusPagePublicSnapshot => {
	const page = { ...snapshot.page, theme: previewTheme(snapshot.page.theme, scheme) }
	if (state === "live") return { ...snapshot, page }
	const shown = simulatePreview(state, {
		components: Arr.map(snapshot.components, (component) => ({
			id: component.id,
			name: component.name,
			description: component.description,
			group: component.group,
			monitorStatus: null,
			manualStatus: component.baseStatus,
			showUptime: component.showUptime,
			monitored: component.monitored,
			days: component.days,
		})),
		incidents: snapshot.incidents,
		nowMs: snapshot.generatedAt,
	})
	return previewSnapshot({
		pageId: snapshot.pageId,
		page,
		components: shown.components,
		incidents: shown.incidents,
		nowMs: snapshot.generatedAt,
	})
}

const msOrNull = (value: string | null): number | null => (value === null ? null : toEpochMs(value))

/** Whether visitors see the incident now, by the publisher's own rule. */
export const isListedIncident = (incident: V2StatusPageIncident, nowMs: number): boolean =>
	isListedSnapshotIncident(
		{
			published: incident.published,
			kind: incident.kind,
			status: incident.status,
			scheduledEnd: msOrNull(incident.scheduled_end),
			resolvedAt: msOrNull(incident.resolved_at),
		},
		nowMs,
	)

export const toSnapshotIncident = (incident: V2StatusPageIncident): StatusPageSnapshotIncident => ({
	id: incident.id,
	kind: incident.kind,
	title: incident.title,
	impact: incident.impact,
	status: incident.status,
	startedAt: toEpochMs(incident.started_at),
	resolvedAt: msOrNull(incident.resolved_at),
	scheduledStart: msOrNull(incident.scheduled_start),
	scheduledEnd: msOrNull(incident.scheduled_end),
	componentIds: incident.component_ids,
	openedByOverlayEntryId: null,
	updates: Arr.map(incident.updates, (update) => ({
		id: update.id,
		status: update.status,
		body: update.body,
		at: toEpochMs(update.created_at),
		source: update.source,
		overlayEntryId: null,
	})).sort((a, b) => Num.subtract(b.at, a.at)),
})

/**
 * What a click in the preview selects: a component or incident, a group (by its first component),
 * or a page setting in the header or footer (a `PreviewField`).
 */
export const PreviewSelection = Schema.Struct({
	kind: Schema.Literals(["component", "incident", "group", "field"]),
	id: Schema.String,
})
export type PreviewSelection = typeof PreviewSelection.Type

const SelectMessage = Schema.Struct({
	type: Schema.Literal("select"),
	kind: PreviewSelection.fields.kind,
	id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u)),
})
const decodeSelect = Schema.decodeUnknownOption(SelectMessage)

/** A preview message's selection; anything not exactly `{ type: "select", kind, id }` is none. */
export const selectionOf = (data: unknown): Option.Option<PreviewSelection> =>
	Option.map(decodeSelect(data), ({ kind, id }) => ({ kind, id }))

/** Inert in the frame: it only posts what was clicked; the frame has no same-origin access. */
const SELECT_SCRIPT = `(function(){var k=["component","incident","group","field"],q=k.map(function(n){return"[data-"+n+"-id]"}).join(",");document.addEventListener("click",function(e){var t=e.target&&e.target.closest?e.target.closest(q):null;if(!t)return;e.preventDefault();for(var i=0;i<k.length;i++){var v=t.getAttribute("data-"+k[i]+"-id");if(v){parent.postMessage({type:"select",kind:k[i],id:v},"*");return}}})})();`

const SELECTABLE_STYLES = `[data-component-id],[data-incident-id],[data-group-id],[data-field-id]{cursor:pointer;border-radius:6px}[data-component-id]:hover,[data-incident-id]:hover,[data-group-id]:hover,[data-field-id]:hover{outline:1px dashed color-mix(in srgb,currentColor 35%,transparent);outline-offset:3px}`

export type PreviewDocumentOptions = Readonly<{
	snapshot: StatusPagePublicSnapshot
	nowMs: number
	/** The editor's preview: what it edits can be clicked, the header and footer included. */
	isSelectable: boolean
	/** Where visitors read the page, for its Slack command; `null` while no status domain is configured. */
	publicUrl: string | null
	/**
	 * The page read for real (the viewer): absolute http(s) links open in a new tab. The editor's
	 * previews keep every link in place. Its frame needs `previewFrame`'s `opensLinks` too.
	 */
	opensLinks?: boolean
}>

/**
 * A srcdoc frame resolves links against the dashboard's URL, so following one loads the dashboard
 * inside the frame. In-page links scroll instead; other links and form posts stay put, except an
 * absolute http(s) link when `opensLinks`, which opens in a new tab.
 */
const stayInFrameScript = (opensLinks: boolean): string =>
	`(function(){var o=${opensLinks};document.addEventListener("click",function(e){if(e.defaultPrevented)return;var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;var h=a.getAttribute("href");if(o&&h&&/^https?:/i.test(h)){a.target="_blank";a.rel="noopener noreferrer";return}e.preventDefault();if(h&&h.charAt(0)==="#"){var t=document.getElementById(decodeURIComponent(h.slice(1)));if(t)t.scrollIntoView({block:"start"})}});document.addEventListener("submit",function(e){e.preventDefault()})})();`

/**
 * Each edit loads a new document in a new frame (`<maple-preview-frame>`), named with the shown
 * frame's scroll, which this puts back before paint. Scrolling reports itself to that element.
 */
const KEEP_SCROLL_SCRIPT = `(function(){var k="${SCROLL_NAME_PREFIX}";var y=window.name.indexOf(k)===0?Number(window.name.slice(k.length)):0;var to=function(){window.scrollTo({top:y,behavior:"instant"})};if(y>0){to();addEventListener("load",to)}addEventListener("scroll",function(){parent.postMessage({type:"${SCROLL_MESSAGE}",y:Math.round(window.scrollY)},"*")},{passive:true})})();`

/** The public page as the renderer draws it, plus, when selectable, the selection script. */
export const previewDocument = (options: PreviewDocumentOptions): string => {
	const preview = options.isSelectable
	const html = renderPage(
		options.snapshot,
		{ _tag: "live", updatedAt: options.nowMs },
		options.nowMs,
		options.publicUrl === null
			? { preview, inDashboard: true }
			: { preview, inDashboard: true, publicUrl: options.publicUrl },
	)
	// No rubber-band at the frame's edges: it bounced the page and chained the scroll to Maple's.
	const stay = `<style>html,body{overscroll-behavior:none}</style><script>${stayInFrameScript(options.opensLinks === true)}</script><script>${KEEP_SCROLL_SCRIPT}</script>`
	if (!options.isSelectable) return Str.replace("</body>", `${stay}</body>`)(html)
	const extra = `<style>${SELECTABLE_STYLES}</style><script>${SELECT_SCRIPT}</script>${stay}`
	return Str.replace("</body>", `${extra}</body>`)(html)
}

export const PREVIEW_FRAME_ID = "status-page-preview-frame"

/**
 * The selections the editor's preview frame posts; other windows and shapes are dropped.
 * Suspended so importing this module never touches `window` (scene tests run in node).
 */
export const previewSelections: Stream.Stream<PreviewSelection> = Stream.suspend(() =>
	Stream.fromEventListener<MessageEvent>(window, "message").pipe(
		Stream.filter((event) => {
			const frame = document.getElementById(PREVIEW_FRAME_ID)
			// A sandboxed frame without `allow-same-origin` posts from the opaque origin "null".
			return (
				frame instanceof HTMLIFrameElement &&
				event.source === frame.contentWindow &&
				event.origin === "null"
			)
		}),
		Stream.flatMap((event) =>
			Option.match(selectionOf(event.data), {
				onNone: () => Stream.empty,
				onSome: (selection) => Stream.make(selection),
			}),
		),
	),
)

export const PREVIEW_STATES: ReadonlyArray<{ value: PreviewState; label: string }> = [
	{ value: "live", label: "Live" },
	{ value: "operational", label: "All clear" },
	{ value: "outage", label: "Outage" },
	{ value: "maintenance", label: "Maintenance" },
]
