import {
	StatusPageIncidentImpact,
	type StatusPageIncidentKind,
	StatusPageIncidentStatus,
} from "@maple/primitives"
import { type StatusPagePublicSnapshot, statusFitsKind } from "@maple/domain/status-page"
import { pageHref, type RenderOptions, renderDocument, renderHeader } from "./document"
import { escapeHtml } from "@maple/strings"
import { IMPACT_LABEL, INCIDENT_STATUS_LABEL } from "./format"
import { activeIncidents, upcomingMaintenance } from "./select"
import { manageStyles } from "./styles"
import { Array as Arr } from "effect"

/** Form field names, shared with the Worker that parses the POST. */
export const MANAGE_FIELDS = {
	token: "token",
	incidentId: "incidentId",
	title: "title",
	status: "status",
	impact: "impact",
	componentIds: "componentIds",
	body: "body",
} as const

/** `incidentId` value that opens a new incident. */
export const NEW_INCIDENT = "new"

/** Status and impact value that keeps the incident's current one; a new incident takes the defaults. */
export const NO_CHANGE = ""

export interface ManageMessage {
	readonly tone: "ok" | "error"
	readonly text: string
}

/** One radio of a question. Radios, not a dropdown: the form has to work without script. */
const choice = (name: string, value: string, label: string, attributes = ""): string =>
	`<label class="check"><input type="radio" name="${name}" value="${escapeHtml(value)}"${attributes}>${escapeHtml(label)}</label>`

/** A target carrying its kind, so the statuses can follow it. */
const targetChoice = (value: string, label: string, kind: StatusPageIncidentKind): string =>
	choice(
		MANAGE_FIELDS.incidentId,
		value,
		label,
		` data-kind="${kind}"${value === NEW_INCIDENT ? " checked" : ""}`,
	)

/**
 * Disables the status group the chosen target cannot take, and clears a choice from it. Without
 * script the server still answers a mismatch with a 400 that names the right group.
 */
const FOLLOW_TARGET_KIND = `(()=>{const q=(s)=>document.querySelector(s),sync=()=>{const k=q('input[name="${MANAGE_FIELDS.incidentId}"]:checked')?.dataset.kind??"incident";document.querySelectorAll("fieldset[data-kind]").forEach((g)=>{g.disabled=g.dataset.kind!==k});if(q('input[name="${MANAGE_FIELDS.status}"]:checked')?.matches(":disabled"))q('input[name="${MANAGE_FIELDS.status}"][value="${NO_CHANGE}"]').checked=true};document.querySelectorAll('input[name="${MANAGE_FIELDS.incidentId}"]').forEach((t)=>t.addEventListener("change",sync));sync()})()`

/** Statuses grouped by lifecycle: posting one to the other kind is rejected, so the form says which is which. */
const statusGroup = (kind: StatusPageIncidentKind, label: string): string =>
	`<fieldset class="kind" data-kind="${kind}"><legend>${label}</legend>${Arr.join(
		Arr.map(
			Arr.filter(StatusPageIncidentStatus.literals, (status) => statusFitsKind(kind, status)),
			(status) => choice(MANAGE_FIELDS.status, status, INCIDENT_STATUS_LABEL[status]),
		),
		"",
	)}</fieldset>`

/** Break-glass form: post an incident update straight to the edge while Maple is down. */
export const renderManagePage = (
	snapshot: StatusPagePublicSnapshot,
	message?: ManageMessage,
	options: RenderOptions = {},
): string => {
	const f = MANAGE_FIELDS
	const incidents = [...activeIncidents(snapshot), ...upcomingMaintenance(snapshot)]
	const notice =
		message === undefined
			? ""
			: `<div class="notice${message.tone === "ok" ? " ok" : ""}" role="status">${escapeHtml(message.text)}</div>`
	const components =
		snapshot.components.length === 0
			? ""
			: `<fieldset><legend>Affected components</legend>${Arr.join(
					Arr.map(
						snapshot.components,
						(component) =>
							`<label class="check"><input type="checkbox" name="${f.componentIds}" value="${escapeHtml(component.id)}">${escapeHtml(component.name)}</label>`,
					),
					"",
				)}</fieldset>`
	const body = Arr.join(
		[
			renderHeader(snapshot, options),
			notice,
			`<section><h2>Post an update</h2><p class="meta">For use while Maple is unreachable. The update shows on the page at once and is imported into Maple when it recovers.</p>`,
			`<form method="post" action="${pageHref(options, "/_manage")}" class="card">`,
			`<label>Break-glass token<input type="password" name="${f.token}" autocomplete="off" required></label>`,
			`<fieldset class="stack"><legend>Incident</legend>${targetChoice(NEW_INCIDENT, "New incident", "incident")}${Arr.join(
				Arr.map(incidents, (incident) =>
					targetChoice(
						incident.id,
						incident.kind === "maintenance" ? `Maintenance: ${incident.title}` : incident.title,
						incident.kind,
					),
				),
				"",
			)}</fieldset>`,
			`<label>Title (new incidents)<input type="text" name="${f.title}" maxlength="200"></label>`,
			`<fieldset><legend>Status</legend>${choice(f.status, NO_CHANGE, "No change (new incidents: Investigating)", " checked")}${statusGroup("incident", "For incidents")}${statusGroup("maintenance", "For maintenance")}</fieldset>`,
			`<fieldset><legend>Impact</legend>${choice(f.impact, NO_CHANGE, "No change (new incidents: Major)", " checked")}${Arr.join(
				Arr.map(StatusPageIncidentImpact.literals, (impact) =>
					choice(f.impact, impact, IMPACT_LABEL[impact]),
				),
				"",
			)}</fieldset>`,
			components,
			`<label>Message<textarea name="${f.body}" maxlength="5000" required></textarea></label>`,
			`<button type="submit">Post update</button></form></section>`,
			`<footer><a href="${pageHref(options, "/")}">Back to the status page</a></footer>`,
		],
		"",
	)
	return renderDocument({
		snapshot,
		options,
		title: `Post an update: ${snapshot.page.name}`,
		styles: manageStyles,
		body,
		head: `<meta name="robots" content="noindex">`,
		script: FOLLOW_TARGET_KIND,
	})
}
