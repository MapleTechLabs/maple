/** Runtime renderer for a migration's three emails: the history arrived, time to check, something is in the way. */
import { escapeHtml } from "@maple/strings"
import { Array as Arr } from "effect"
import { brandValues } from "./brand"
import { C, rowBorder } from "./delta-render"
import { FRAGMENTS, PAGE } from "./generated/migration"
import { fill, preheaderPadding, truncate } from "./template"

export interface MigrationEmailProps {
	orgName: string
	title: string
	tone: "ok" | "accent" | "problem"
	text: string
	rows?: ReadonlyArray<{ readonly label: string; readonly value: string }> | undefined
	/** What to paste into the coding agent, and a line under it. */
	prompt?: { readonly text: string; readonly note: string } | undefined
	link: { readonly url: string; readonly label: string }
}

const ACCENT = { ok: C.green, accent: C.orange, problem: C.red } as const

export function renderMigrationEmail(props: MigrationEmailProps): string {
	const { rows = [], prompt } = props
	return fill(
		PAGE,
		{
			previewText: props.text,
			title: props.title,
			orgName: truncate(props.orgName, 60),
			accentColor: ACCENT[props.tone],
			text: props.text,
			linkUrl: props.link.url,
			linkLabel: props.link.label,
			...brandValues(),
		},
		{
			preheaderPad: escapeHtml(preheaderPadding(props.text)),
			details:
				rows.length === 0
					? ""
					: fill(
							FRAGMENTS.details,
							{},
							{
								rows: Arr.join(
									Arr.map(rows, (row, index) =>
										fill(FRAGMENTS.detailRow, {
											...row,
											rowBorder: rowBorder(index, rows.length),
										}),
									),
									"",
								),
							},
						),
			prompt:
				prompt === undefined
					? ""
					: fill(FRAGMENTS.prompt, { prompt: prompt.text, promptNote: prompt.note }),
		},
	)
}
