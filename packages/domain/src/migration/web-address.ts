// Addresses an agent or an uploaded file brings along. People click them and agents put them in
// commands, so only plain web addresses are kept.

import { String as Str } from "effect"
import { MIGRATION_URL_MAX } from "./model"

/** The address as it is stored, or null when it is not one to show. */
export const webAddressOf = (value: string): string | null => {
	// `URL` drops tabs and line breaks silently, so they are refused before.
	if (/[\s\p{Cc}\p{Cf}]/u.test(value) || !URL.canParse(value)) return null
	const url = new URL(value)
	const isPlain =
		(url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === ""
	return isPlain && url.href.length <= MIGRATION_URL_MAX ? url.href : null
}

/** A pull request's address ends up in shell commands: only the characters such an address needs. */
export const pullRequestAddressOf = (value: string): string | null => {
	const address = webAddressOf(value)
	return address !== null && /^[\w./:~%-]+$/.test(address) ? address : null
}

/** A value as one word in a shell command. */
export const shellQuoted = (value: string): string => `'${Str.replaceAll("'", `'\\''`)(value)}'`
