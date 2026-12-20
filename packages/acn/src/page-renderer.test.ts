import { Effect } from "effect"
import { readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { describe, expect, it } from "vitest"
import { betterRead, type PageRead, readPage, shouldRender } from "./page-reader"
import { landedBlocked, MAX_RENDER_REQUESTS, proxyTargetAllowed, renderedText, renderPage, requestAllowed, systemBrowser } from "./page-renderer"

const read = (text: string): PageRead => ({ _tag: "Read", text })
const unread = (reason: string): PageRead => ({ _tag: "Unread", reason })
const prose = "Une phrase assez longue pour compter comme du texte lisible dans une page. ".repeat(4)

describe("when pages are rendered in a browser", () => {
  it("renders in fallback mode only a page a plain read found nearly empty, never one that refused or isn't public", () => {
    expect(shouldRender("fallback", read("court"))).toBe(true)
    expect(shouldRender("fallback", read(prose))).toBe(false)
    expect(shouldRender("fallback", unread("the page has no readable text in its HTML (it may be built by JavaScript in the browser)"))).toBe(true)
    expect(shouldRender("fallback", unread("the site refused automated reading (HTTP 403)"))).toBe(false)
    expect(shouldRender("fallback", unread("its address is not a public web address"))).toBe(false)
    expect(shouldRender("off", read(""))).toBe(false)
  })

  it("keeps whichever read found more, and a render's reason only when neither read", () => {
    expect(betterRead(read("short"), read(prose))).toEqual(read(prose))
    expect(betterRead(read(prose), read("short"))).toEqual(read(prose))
    expect(betterRead(read(prose), unread("blocked"))).toEqual(read(prose))
    // A nearly empty page that blocked its render is said to be blocked, rather than shown as its scraps.
    expect(betterRead(read("short"), unread("blocked"))).toEqual(unread("blocked"))
    expect(betterRead(unread("plain"), unread("rendered"))).toEqual(unread("rendered"))
  })

  it("asks the browser according to the mode, and never for YouTube", async () => {
    const asked: Array<string> = []
    const page = (address: string) => Effect.sync(() => {
      asked.push(address)
      return read(prose)
    })
    const options = (mode: "off" | "fallback" | "always") => ({ language: "fr", acceptConsent: true, render: { mode, page } })
    // A private address fails the plain read without being rendered in fallback mode.
    expect(await Effect.runPromise(readPage("http://127.0.0.1:9/", options("fallback")))).toMatchObject({ _tag: "Unread" })
    expect(await Effect.runPromise(readPage("http://127.0.0.1:9/", options("off")))).toMatchObject({ _tag: "Unread" })
    expect(asked).toEqual([])
    expect(await Effect.runPromise(readPage("https://example.org/", options("always")))).toEqual(read(prose))
    expect(asked).toEqual(["https://example.org/"])
    asked.length = 0
    await Effect.runPromise(readPage("https://www.youtube.com/@x/videos", { ...options("always"), timeoutMs: 1 }))
    expect(asked).toEqual([])
  })
})

describe("what the browser may load", () => {
  it("allows only public http(s), inline data, and no images, media or fonts", () => {
    expect(requestAllowed("https://www.bienici.com/app.js", "Script", 1)).toBe(true)
    expect(requestAllowed("data:text/plain,hi", "Other", 1)).toBe(true)
    for (const [url, type] of [
      ["http://127.0.0.1:8888/", "Document"], ["http://192.168.1.1/", "XHR"], ["http://[::1]/", "Fetch"], ["http://localhost:3000/", "Script"],
      ["file:///C:/Windows/win.ini", "Document"], ["ws://127.0.0.1:9222/devtools", "WebSocket"], ["chrome://settings", "Document"],
      ["https://example.org/a.png", "Image"], ["https://example.org/a.mp4", "Media"], ["https://example.org/a.woff2", "Font"],
    ] as const) expect(requestAllowed(url, type, 1), url).toBe(false)
    expect(requestAllowed("https://example.org/", "XHR", MAX_RENDER_REQUESTS + 1)).toBe(false)
  })

  it("lets the proxy connect only to public addresses or names it will check after resolving them", () => {
    expect(proxyTargetAllowed("www.leparisien.fr")).toBe(true)
    expect(proxyTargetAllowed("93.184.216.34")).toBe(true)
    for (const host of ["127.0.0.1", "10.1.2.3", "[::1]", "169.254.169.254", "localhost", "printer.local", "metadata.google.internal", ""]) {
      expect(proxyTargetAllowed(host), host).toBe(false)
    }
  })

  it("recognizes consent and anti-bot pages a site sends the browser to", () => {
    expect(landedBlocked("https://www.bienici.com/jail")).toBeDefined()
    expect(landedBlocked("https://consent.google.com/m?continue=x")).toBeDefined()
    expect(landedBlocked("https://example.org/cdn-cgi/challenge-platform/h/b")).toBeDefined()
    expect(landedBlocked("https://www.leparisien.fr/politique/article.php")).toBeUndefined()
  })

  it("gives the model a page's prose, then its main links with their addresses, within the limit", () => {
    const text = renderedText({
      html: `<main><p>${prose}</p></main>`,
      body: "",
      links: [{ text: "Appartement 3 pièces 65 m² Paris 11e", href: "https://example.org/annonce/1" }],
    }, 2_000)
    expect(text).toContain(prose.trim().slice(0, 50))
    expect(text).toContain("Links on the page:\n- Appartement 3 pièces 65 m² Paris 11e — https://example.org/annonce/1")
    expect(renderedText({ html: "", body: "x ".repeat(5_000), links: [] }, 1_000).length).toBeLessThanOrEqual(1_000)
  })
})

describe.skipIf(systemBrowser() === undefined)("a real render", () => {
  const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith("magnitude-render-"))

  it("refuses a host name that resolves to this machine, and leaves no browser folder behind", async () => {
    const before = leftovers().length
    const result = await Effect.runPromise(renderPage("http://localtest.me:8888/", { maxChars: 1_000, timeoutMs: 15_000, acceptConsent: false }))
    expect(result).toMatchObject({ _tag: "Unread" })
    expect(leftovers().length).toBe(before)
  }, 30_000)

  it("cleans up when the render runs out of time", async () => {
    const before = leftovers().length
    const result = await Effect.runPromise(renderPage("https://example.org/", { maxChars: 1_000, timeoutMs: 50, acceptConsent: false }))
    expect(result).toMatchObject({ _tag: "Unread" })
    expect(leftovers().length).toBe(before)
  }, 30_000)
})
