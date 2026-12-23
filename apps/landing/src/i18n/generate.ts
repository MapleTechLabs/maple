import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { Array as Arr, Number as Num, Order, Record as Rec, Schema, String as Str } from "effect"
import { locales, type Locale } from "./locale.ts"

type Catalog = Readonly<Record<string, string>>

const decodeCatalog = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)
const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String))

const PLACEHOLDER = /\{(\w+)\}/

export const catalogUrl = (locale: Locale) => new URL(`../../messages/${locale}.json`, import.meta.url)

/** `Hi {name}` as `"Hi " + i.name`: splitting on a capture group leaves the names at odd indexes. */
const expression = (text: string): string => {
	const parts = Arr.map(text.split(PLACEHOLDER), (part, index) =>
		Num.remainder(index, 2) === 1 ? `i.${part}` : quote(part),
	)
	return Arr.join(
		Arr.filter(parts, (part, index) => index === 0 || part !== '""'),
		" + ",
	)
}

const inputsOf = (text: string): ReadonlyArray<string> =>
	Arr.sort(
		Arr.dedupe(Arr.map(Arr.fromIterable(text.matchAll(/\{(\w+)\}/g)), (match) => match[1] ?? "")),
		Order.String,
	)

/** One exported function per message, so a browser bundle keeps only the messages it calls. */
export const renderMessages = (catalogs: Readonly<Record<Locale, Catalog>>) => {
	const messages = Arr.map(Rec.toEntries(catalogs.en), ([key, english]) => {
		const inputs = inputsOf(english)
		const translations = Arr.map(locales, (locale) => {
			const text = catalogs[locale][key]
			if (text === undefined) throw new Error(`messages/${locale}.json has no "${key}"`)
			if (Arr.join(inputsOf(text), ",") !== Arr.join(inputs, ","))
				throw new Error(`messages/${locale}.json "${key}" has other placeholders than en.json`)
			return expression(text)
		})
		const parameter = inputs.length === 0 ? "" : "i"
		const type = Arr.join(
			Arr.map(inputs, (input) => `${input}: string | number`),
			"; ",
		)
		return {
			js: `export const ${key} = (${parameter}) => pick([${Arr.join(translations, ", ")}])`,
			dts: `/** ${Str.replaceAll("*/", "*\\/")(english)} */\nexport declare const ${key}: (${parameter && `i: { ${type} }`}) => string`,
		}
	})
	return {
		js: `import { getLocale, locales } from "./locale.ts"\n\nconst pick = (texts) => texts[locales.indexOf(getLocale())]\n\n${Arr.join(
			Arr.map(messages, (message) => message.js),
			"\n",
		)}\n`,
		dts: `${Arr.join(
			Arr.map(messages, (message) => message.dts),
			"\n",
		)}\n`,
	}
}

const writeIfChanged = (name: string, content: string) => {
	const file = fileURLToPath(new URL(name, import.meta.url))
	if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) fs.writeFileSync(file, content)
}

const readCatalog = (locale: Locale) => decodeCatalog(fs.readFileSync(catalogUrl(locale), "utf8"))

/** Writes `messages.js` and `messages.d.ts` from `messages/*.json`; both are gitignored. */
export const writeMessages = (): void => {
	const { js, dts } = renderMessages({
		en: readCatalog("en"),
		ja: readCatalog("ja"),
		ko: readCatalog("ko"),
	})
	writeIfChanged("messages.js", js)
	writeIfChanged("messages.d.ts", dts)
}
