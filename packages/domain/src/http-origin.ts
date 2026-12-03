import { Option, String as Str } from "effect"

/** A raw string parsed as a URL, or none when it does not parse. */
export const parseUrl = Option.liftThrowable((raw: string) => new URL(raw))

/** An absolute http(s) URL's origin (scheme, host and port), or none for anything else. */
export const httpOriginOf = (raw: string): Option.Option<string> =>
	Option.map(
		Option.filter(
			parseUrl(Str.trim(raw)),
			(url) => url.protocol === "https:" || url.protocol === "http:",
		),
		(url) => url.origin,
	)
