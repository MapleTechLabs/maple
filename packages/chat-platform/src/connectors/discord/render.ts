/**
 * Blocks → a Discord message body.
 *
 * Pure, and the only place Discord's dialect is written down: its markdown subset (no tables, no
 * raw HTML), its embeds, its action rows, and the two limits that decide what a body may contain.
 *
 * Verified against Discord's REST documentation for API v10: message `content` is at most 2000
 * characters, a message carries at most 10 embeds, an action row at most 5 buttons, and a button's
 * `custom_id` is 1–100 characters.
 */
import { chatActionControlId, chatAlertAckControlId, type ChatActionToken } from "../../action-token"
import type {
	ChatAlertAcknowledge,
	ChatAlertBlock,
	ChatAlertLink,
	ChatBlock,
	ChatToolActivity,
} from "../../render/blocks"
import { truncate as clamp } from "@maple/strings"
import { Number as Num, DateTime, Array as Arr, Option, String as Str } from "effect"

/** https://discord.com/developers — Create/Edit Message JSON params, API v10. */
export interface DiscordEmbed {
	readonly title?: string
	readonly url?: string
	readonly description?: string
	/** The bar down the side, as a 24-bit integer. */
	readonly color?: number
	readonly fields?: ReadonlyArray<{
		readonly name: string
		readonly value: string
		readonly inline: boolean
	}>
	readonly image?: { readonly url: string }
	readonly footer?: { readonly text: string }
	/** ISO 8601; Discord shows it in each reader's own timezone. */
	readonly timestamp?: string
}

export interface DiscordButton {
	readonly type: 2
	/** 1 = primary, 2 = secondary, 3 = success, 4 = danger. */
	readonly style: 1 | 2 | 3 | 4
	readonly label: string
	readonly custom_id: string
}

/** Style 5: opens `url` in the browser and sends the bot nothing. */
export interface DiscordLinkButton {
	readonly type: 2
	readonly style: 5
	readonly label: string
	readonly url: string
}

export interface DiscordActionRow {
	readonly type: 1
	readonly components: ReadonlyArray<DiscordButton | DiscordLinkButton>
}

export interface DiscordMessagePayload {
	readonly content: string
	readonly embeds: ReadonlyArray<DiscordEmbed>
	readonly components: ReadonlyArray<DiscordActionRow>
	/**
	 * Nothing the model writes may ping anybody. An agent quoting a service called `@everyone`, or
	 * a log line holding a role mention, would otherwise notify a whole server.
	 */
	readonly allowed_mentions: { readonly parse: ReadonlyArray<string> }
}

export const MAX_CONTENT_CHARS = 2000
export const MAX_EMBEDS = 10
export const MAX_ACTION_ROWS = 5
const MAX_EMBED_TITLE_CHARS = 256
const MAX_EMBED_DESCRIPTION_CHARS = 4096
const MAX_EMBED_FIELDS = 25
const MAX_FIELD_NAME_CHARS = 256
const MAX_FIELD_VALUE_CHARS = 1024
const MAX_FOOTER_CHARS = 2048
/** Discord's limit across EVERY embed on a message, which the per-field clamps cannot enforce. */
const MAX_EMBED_TOTAL_CHARS = 6000
export const MAX_CUSTOM_ID_CHARS = 100
const MAX_BUTTON_LABEL_CHARS = 80
const MAX_ROW_BUTTONS = 5
const MAX_BUTTON_URL_CHARS = 512

/** What one message's worth of blocks becomes. */
export const renderDiscordMessage = (blocks: ReadonlyArray<ChatBlock>): DiscordMessagePayload => {
	const lines: Array<string> = []
	const embeds: Array<DiscordEmbed> = []
	const rows: Array<DiscordActionRow> = []
	let embedChars = 0

	for (const block of blocks) {
		switch (block.kind) {
			case "prose":
				lines.push(block.markdown)
				break
			case "page":
				lines.push(block.fallback)
				break
			case "chart": {
				// A title and a summary are built from model-authored chart JSON, which is bounded by
				// nothing; an over-long field is not a bad embed, it is a rejected message — and so is
				// a set of embeds that is individually fine but too long together.
				const title = block.title === null ? null : clamp(block.title, MAX_EMBED_TITLE_CHARS)
				const description = clamp(block.summary, MAX_EMBED_DESCRIPTION_CHARS)
				const cost = Num.sum(title?.length ?? 0, description.length)
				if (
					block.imageUrl !== null &&
					embeds.length < MAX_EMBEDS &&
					Num.sum(embedChars, cost) <= MAX_EMBED_TOTAL_CHARS
				) {
					embeds.push({
						...(title === null ? undefined : { title }),
						description,
						image: { url: block.imageUrl },
					})
					embedChars = Num.sum(embedChars, cost)
					break
				}
				lines.push(block.title === null ? block.summary : `**${block.title}** — ${block.summary}`)
				break
			}
			case "entity": {
				// A quote block is the closest Discord has to the card the web transcript draws, and it
				// survives sitting between two paragraphs.
				const label = block.url === null ? block.label : `[${block.label}](${block.url})`
				const detail = block.detail === null ? "" : `\n> ${block.detail}`
				lines.push(`> **${ENTITY_LABELS[block.entity]}** ${label}${detail}`)
				break
			}
			case "activity":
				if (block.tools.length > 0) lines.push(Arr.join(Arr.map(block.tools, toolLabel), " · "))
				break
			case "approval": {
				const { outcome } = block
				if (outcome !== null) {
					// A decided proposal loses its buttons: Discord leaves a component clickable
					// forever, and the click would only be answered "settled". What it asked for gives
					// way to what came of it, with who decided underneath.
					const link = outcome.url === null ? "" : ` [Open in Maple](${outcome.url})`
					lines.push(
						outcome.text === ""
							? `**\`${block.toolName}\`** ${outcome.decision}${link}`
							: `${outcome.text}${link}\n-# ${outcome.decision}`,
					)
					break
				}
				const detail = block.summary === "" ? "" : `\n${block.summary}`
				lines.push(`**Approve \`${block.toolName}\`?**${detail}`)
				// Each approval is one action row, and a message carries at most five of them — a sixth
				// would be rejected along with the whole turn.
				const row = rows.length < MAX_ACTION_ROWS ? approvalRow(block.token, block.toolName) : null
				if (row === null) lines.push("This one has to be approved in Maple.")
				else rows.push(row)
				break
			}
			case "notice":
				// Stars, not underscores: a URL may end in `_`, and the link rewrite keeps it.
				lines.push(block.tone === "error" ? `**${block.text}**` : `*${block.text}*`)
				break
			case "alert": {
				const row = rows.length < MAX_ACTION_ROWS ? alertRow(block) : null
				if (row !== null) rows.push(row)
				const embed = alertEmbed(block, row === null ? block.links : linksWithoutButton(block))
				const cost = embedCost(embed)
				if (embeds.length < MAX_EMBEDS && Num.sum(embedChars, cost) <= MAX_EMBED_TOTAL_CHARS) {
					embeds.push(embed)
					embedChars = Num.sum(embedChars, cost)
					break
				}
				lines.push(`**${block.title}**\n${block.summary}`)
				break
			}
			default:
				// A block kind added to the neutral model but not to this dialect would otherwise
				// render as nothing at all.
				block satisfies never
		}
	}

	const content = withoutLinkPreviews(Arr.join(lines, "\n\n"))
	return {
		// The neutral cut works to an estimate of what a dialect costs, and a body over the limit is
		// rejected whole — so the estimate is clamped here rather than trusted.
		content: content === "" && embeds.length === 0 ? EMPTY_CONTENT : clampSuppressed(content),
		embeds,
		components: rows,
		allowed_mentions: { parse: [] },
	}
}

/** What an embed spends of {@link MAX_EMBED_TOTAL_CHARS}: every text field Discord counts. */
const embedCost = (embed: DiscordEmbed): number =>
	Num.sum(
		Num.sum(
			Num.sum(embed.title?.length ?? 0, embed.description?.length ?? 0),
			embed.footer?.text.length ?? 0,
		),
		Arr.reduce(embed.fields ?? [], 0, (total, field) =>
			Num.sum(Num.sum(total, field.name.length), field.value.length),
		),
	)

/**
 * An alert as the embed it has always been on Discord: the title linking into Maple, the summary,
 * the facts as fields, the chart and a footer, with the state as the bar colour. `textLinks` are the
 * links no button carries.
 */
const alertEmbed = (block: ChatAlertBlock, textLinks: ReadonlyArray<ChatAlertLink>): DiscordEmbed => {
	const primary = Option.getOrElse(
		Arr.findFirst(block.links, (link) => link.primary),
		() => block.links[0],
	)
	const links = Arr.join(
		Arr.map(textLinks, (link) => `[${link.label}](${link.url})`),
		" · ",
	)
	const acknowledgedBy = block.acknowledge?.acknowledgedBy ?? null
	const fields = Arr.map(
		[
			...(acknowledgedBy === null
				? []
				: [{ name: "Acknowledged by", value: acknowledgedBy, inline: false }]),
			...Arr.map(block.fields, (field) => ({
				name: field.label,
				value: field.value,
				inline: field.wide !== true,
			})),
			...(links === "" ? [] : [{ name: "Links", value: links, inline: false }]),
		].slice(0, MAX_EMBED_FIELDS),
		(field) => ({
			name: clamp(field.name, MAX_FIELD_NAME_CHARS),
			value: clamp(field.value, MAX_FIELD_VALUE_CHARS),
			inline: field.inline,
		}),
	)
	// A footer is plain text on Discord, so inline code would show its backticks.
	const footer = Arr.join(
		Arr.map(block.footer, (part) => Str.replaceAll("`", "")(part)),
		"  ·  ",
	)
	return {
		title: clamp(block.title, MAX_EMBED_TITLE_CHARS),
		...Option.match(Option.fromUndefinedOr(primary), {
			onNone: () => undefined,
			onSome: (primary) => ({ url: primary.url }),
		}),
		color: Number.parseInt(Str.slice(1)(block.color), 16),
		...(block.summary === ""
			? undefined
			: { description: clamp(block.summary, MAX_EMBED_DESCRIPTION_CHARS) }),
		fields,
		...(block.imageUrl === null ? undefined : { image: { url: block.imageUrl } }),
		...(footer === "" ? undefined : { footer: { text: clamp(footer, MAX_FOOTER_CHARS) } }),
		...(block.sentAtMs === null
			? undefined
			: { timestamp: DateTime.formatIso(DateTime.makeUnsafe(block.sentAtMs)) }),
	}
}

/**
 * A message with nothing in it: Discord rejects a body carrying no content, no embed and no
 * component, and the driver empties a message that a retraction shrank a turn past.
 */
export const EMPTY_CONTENT = "—"

/** Code spans and fences, where Discord neither links nor previews a URL; an escaped backtick opens none. */
const CODE = /((?<!\\)```[\s\S]*?```|(?<!\\)`[^`\n]*`)/
/** A markdown link's target (balanced parentheses kept), an already-suppressed `<url>`, or a bare URL. */
const LINK =
	/(\]\(\s*)<?(https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)>?(?=\s*\))|<https?:\/\/[^\s>]+>|https?:\/\/[^\s<>[\]\\`]+/gi
/** Sentence punctuation or bold/italic stars after a URL, which are not part of it. */
const TRAILING = ".,;:!?'\"*"

const count = (text: string, char: string) => Num.decrement(Str.split(char)(text).length)

/**
 * How many characters at the end of `text` are in `set`: one backward pass. An anchored `[...]+$`
 * regex retries from every start in a long run, which is quadratic on a crafted message.
 */
const trailingRun = (text: string, set: string): number => {
	const chars = Str.split("")(text)
	const last = Arr.findLastIndex(chars, (char) => !Str.includes(char)(set))
	return Num.subtract(
		Num.decrement(chars.length),
		Option.getOrElse(last, () => -1),
	)
}

const dropEnd = (text: string, n: number) => Str.slice(0, Num.subtract(Str.length(text), n))(text)

/**
 * The URL without what follows it in prose: trailing punctuation, `)` it never opened, and a `_` or
 * `~` run only when the same mark opens right before it (emphasis), since both are valid in a URL.
 */
const urlPart = (url: string, before: string): string => {
	const suffix = before === "_" || before === "~" ? `${TRAILING}${before}` : TRAILING
	const trimmed = dropEnd(url, trailingRun(url, suffix))
	const unopened = Num.ReducerMin.combine(
		trailingRun(trimmed, ")"),
		Num.ReducerMax.combine(0, Num.subtract(count(trimmed, ")"), count(trimmed, "("))),
	)
	const cut = dropEnd(trimmed, unopened)
	return dropEnd(cut, trailingRun(cut, suffix))
}

const suppressBare = (url: string, before: string): string => {
	const tail = urlPart(url, before)
	return `<${tail}>${Str.slice(tail.length)(url)}`
}

const suppressMatch = (match: RegExpMatchArray, before: string): string => {
	const [whole, open, target] = match
	if (open !== undefined && target !== undefined) return `${open}<${target}>`
	return Str.startsWith("<")(whole) ? whole : suppressBare(whole, before)
}

/** One stretch of prose outside code, with each URL rewritten in place. */
const suppressInProse = (prose: string): string => {
	const rebuilt = Arr.reduce(
		Arr.fromIterable(Str.matchAll(LINK)(prose)),
		{ text: "", at: 0 },
		(acc, match) => {
			const index = match.index ?? acc.at
			return {
				text: `${acc.text}${Str.slice(acc.at, index)(prose)}${suppressMatch(match, Str.slice(Num.decrement(index), index)(prose))}`,
				at: Num.sum(index, match[0].length),
			}
		},
	)
	return `${rebuilt.text}${Str.slice(rebuilt.at)(prose)}`
}

/**
 * Every URL in `content` as Discord's no-preview form: `<url>`, and `[text](<url>)` for a link.
 * Discord fetches a preview of a posted URL itself, with no click, so a model-written URL carrying
 * data would be requested as soon as it is posted. Embeds the bot builds are left alone.
 */
export const withoutLinkPreviews = (content: string): string =>
	Arr.join(
		Arr.map(Str.split(CODE)(content), (part, index) =>
			Num.remainder(index, 2) === 1 ? part : suppressInProse(part),
		),
		"",
	)

/**
 * Content cut to Discord's limit with every URL still suppressed: a cut through a code span leaves
 * an unclosed backtick, which makes the URLs after it prose, so they are rewritten again.
 */
const clampSuppressed = (text: string): string => {
	const rewritten = withoutLinkPreviews(clampContent(text))
	return rewritten.length <= MAX_CONTENT_CHARS ? rewritten : clampContent(rewritten)
}

/** {@link clamp} for content, never leaving a cut URL behind: an unclosed `<url` would preview. */
const clampContent = (text: string): string =>
	text.length <= MAX_CONTENT_CHARS
		? text
		: `${Str.replace(/<?https?:\/\/[^\s>]*$/i, "")(Str.slice(0, Num.decrement(MAX_CONTENT_CHARS))(text))}…`

const ENTITY_LABELS = {
	trace: "Trace",
	service: "Service",
	error: "Error",
	log: "Log",
} as const

/**
 * The status line: the phrase, then whether the call failed. The ellipsis stays once the call
 * finishes: dropping it on completion only made the line jump, "Running a query…" to
 * "Running a query".
 */
const toolLabel = (tool: ChatToolActivity): string => {
	const detail = tool.detail === null ? "" : ` (${tool.detail})`
	const status = tool.status === "failed" ? "… (failed)" : "…"
	return `${tool.label}${detail}${status}`
}

const fitsButton = (link: ChatAlertLink): boolean => link.url.length <= MAX_BUTTON_URL_CHARS

/** The links that have to stay text: Discord rejects a whole message over one long button URL. */
const linksWithoutButton = (block: ChatAlertBlock): ReadonlyArray<ChatAlertLink> =>
	Arr.filter(block.links, (link) => !fitsButton(link))

/** An alert's buttons: Acknowledge (Unacknowledge once acked) while it is open, then its links. */
const alertRow = (block: ChatAlertBlock): DiscordActionRow | null => {
	const components = Arr.take(
		[
			...(block.acknowledge === undefined ? [] : [ackButton(block.acknowledge)]),
			...Arr.map(Arr.filter(block.links, fitsButton), (link): DiscordLinkButton => ({
				type: 2,
				style: 5,
				label: clamp(link.label, MAX_BUTTON_LABEL_CHARS),
				url: link.url,
			})),
		],
		MAX_ROW_BUTTONS,
	)
	return components.length === 0 ? null : { type: 1, components }
}

const ackButton = (ack: ChatAlertAcknowledge): DiscordButton => {
	const acknowledged = ack.acknowledgedBy !== null
	return {
		type: 2,
		style: acknowledged ? 2 : 1,
		label: acknowledged ? "Unacknowledge" : "Acknowledge",
		custom_id: chatAlertAckControlId(acknowledged ? "unacknowledge" : "acknowledge", ack.incidentId),
	}
}

/**
 * The two buttons, carrying the driver's action control id through Discord's `custom_id`.
 *
 * The id itself is Maple's, not Discord's — the host reads the decision back off it, so the format
 * is `chatActionControlId`'s and this connector only holds it to its own length limit. A tool call
 * id is assigned by the model provider, so that length is not ours to bound: a pair that would not
 * fit is dropped rather than sent, because Discord rejects the whole message over one oversized
 * `custom_id`.
 */
const approvalRow = (token: ChatActionToken, toolName: string): DiscordActionRow | null => {
	const approve = chatActionControlId("approve", token)
	const deny = chatActionControlId("deny", token)
	if (approve.length > MAX_CUSTOM_ID_CHARS || deny.length > MAX_CUSTOM_ID_CHARS) return null
	return {
		type: 1,
		components: [
			{
				type: 2,
				style: 3,
				label: Str.slice(0, MAX_BUTTON_LABEL_CHARS)(`Run ${toolName}`),
				custom_id: approve,
			},
			{ type: 2, style: 4, label: "Skip", custom_id: deny },
		],
	}
}
