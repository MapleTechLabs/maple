import { describe, expect, it } from "vitest"
import { classifyEmailDomain, emailDomainOf, isFreeMail } from "./email-class"

describe("isFreeMail", () => {
	it("recognizes free mail providers", () => {
		for (const domain of [
			"outlook.es",
			"yahoo.com.br",
			"gmx.ch",
			"mail.gmail.com",
			"abc.privaterelay.appleid.com",
			"foxmail.com",
		]) {
			expect(isFreeMail(domain), domain).toBe(true)
		}
	})

	it("distinguishes company domains", () => {
		for (const domain of ["live.acme.com", "outlookventures.com", "acme.io"]) {
			expect(isFreeMail(domain), domain).toBe(false)
		}
	})
})

describe("classifyEmailDomain", () => {
	it("classifies work addresses", () => {
		for (const domain of ["acme.io", "mail.acme.co.uk", "outlookventures.com", "maple.dev"]) {
			expect(classifyEmailDomain(domain), domain).toBe("work")
		}
	})

	it("classifies personal addresses", () => {
		for (const domain of ["gmail.com", "yahoo.com.br", "proton.me", "abc.privaterelay.appleid.com"]) {
			expect(classifyEmailDomain(domain), domain).toBe("personal")
		}
	})

	it("classes a throwaway inbox as personal", () => {
		expect(classifyEmailDomain("mailinator.com")).toBe("personal")
	})

	it("ignores case and surrounding whitespace", () => {
		expect(classifyEmailDomain(" GMail.COM ")).toBe("personal")
		expect(classifyEmailDomain("Acme.IO")).toBe("work")
	})

	it("skips unclassifiable domains", () => {
		for (const domain of [undefined, null, "", "   ", "localhost"]) {
			expect(classifyEmailDomain(domain), String(domain)).toBeUndefined()
		}
	})
})

describe("emailDomainOf", () => {
	it("reads the lowercase domain after the last @", () => {
		expect(emailDomainOf("Jane.Doe@Acme.IO")).toBe("acme.io")
		expect(emailDomainOf('"odd@local"@gmail.com ')).toBe("gmail.com")
	})

	it("ignores malformed addresses", () => {
		for (const address of [undefined, null, "", "jane", "jane@", "+15551234567"]) {
			expect(emailDomainOf(address), String(address)).toBeUndefined()
		}
	})
})
