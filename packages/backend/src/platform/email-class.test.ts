import { describe, expect, it } from "vitest"
import { classifyEmailDomain, emailDomainOf, isFreeMail } from "./email-class"

describe("isFreeMail", () => {
	it.each([
		"outlook.es",
		"yahoo.com.br",
		"gmx.ch",
		"mail.gmail.com",
		"abc.privaterelay.appleid.com",
		"foxmail.com",
	])("treats %s as free mail", (domain) => {
		expect(isFreeMail(domain)).toBe(true)
	})

	it.each(["live.acme.com", "outlookventures.com", "acme.io"])("treats %s as a company", (domain) => {
		expect(isFreeMail(domain)).toBe(false)
	})
})

describe("classifyEmailDomain", () => {
	it.each(["acme.io", "mail.acme.co.uk", "outlookventures.com", "maple.dev"])(
		"classes %s as work",
		(domain) => {
			expect(classifyEmailDomain(domain)).toBe("work")
		},
	)

	it.each(["gmail.com", "yahoo.com.br", "proton.me", "abc.privaterelay.appleid.com"])(
		"classes the free-mail domain %s as personal",
		(domain) => {
			expect(classifyEmailDomain(domain)).toBe("personal")
		},
	)

	it("classes a throwaway inbox as personal", () => {
		expect(classifyEmailDomain("mailinator.com")).toBe("personal")
	})

	it("ignores case and surrounding whitespace", () => {
		expect(classifyEmailDomain(" GMail.COM ")).toBe("personal")
		expect(classifyEmailDomain("Acme.IO")).toBe("work")
	})

	it.each([undefined, null, "", "   ", "localhost"])("gives %j no class", (domain) => {
		expect(classifyEmailDomain(domain)).toBeUndefined()
	})
})

describe("emailDomainOf", () => {
	it("reads the lowercase domain after the last @", () => {
		expect(emailDomainOf("Jane.Doe@Acme.IO")).toBe("acme.io")
		expect(emailDomainOf('"odd@local"@gmail.com ')).toBe("gmail.com")
	})

	it.each([undefined, null, "", "jane", "jane@", "+15551234567"])("finds no domain in %j", (address) => {
		expect(emailDomainOf(address)).toBeUndefined()
	})
})
