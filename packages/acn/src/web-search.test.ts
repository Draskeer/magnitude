import { Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { type ChatMessage, WebSearchSettings, webSearchUrlProblem } from "@magnitudedev/acn-protocol"
import { newId, started } from "./chat/chat.test-support"
import { buildRequest, webSearchNote } from "./chat/request"
import { searchEndpoint, webSearchQuery, webSearchResults } from "./web-search"

describe("web search settings", () => {
  it("accepts an http(s) instance address and refuses anything a search URL can't be built on", () => {
    expect(webSearchUrlProblem("http://127.0.0.1:8888")).toBeUndefined()
    expect(webSearchUrlProblem("https://search.example.org/searx/")).toBeUndefined()
    expect(webSearchUrlProblem("")).toBeDefined()
    expect(webSearchUrlProblem(" http://127.0.0.1:8888")).toBeDefined()
    expect(webSearchUrlProblem("127.0.0.1:8888")).toBeDefined()
    expect(webSearchUrlProblem("ftp://127.0.0.1")).toBeDefined()
    expect(webSearchUrlProblem("http://user:secret@127.0.0.1:8888")).toBeDefined()
    expect(webSearchUrlProblem("http://127.0.0.1:8888/?q=x")).toBeDefined()
    const decode = Schema.decodeUnknownEither(WebSearchSettings)
    expect(decode({ enabled: true, url: "http://127.0.0.1:8888", maxResults: 5 })._tag).toBe("Right")
    expect(decode({ enabled: true, url: "http://127.0.0.1:8888", maxResults: 0 })._tag).toBe("Left")
    expect(decode({ enabled: true, url: "javascript:alert(1)", maxResults: 5 })._tag).toBe("Left")
  })

  it("builds the search endpoint on the instance address, with or without a path", () => {
    expect(searchEndpoint("http://127.0.0.1:8888")).toBe("http://127.0.0.1:8888/search")
    expect(searchEndpoint("http://127.0.0.1:8888/")).toBe("http://127.0.0.1:8888/search")
    expect(searchEndpoint("https://example.org/searx/")).toBe("https://example.org/searx/search")
  })
})

describe("web search results", () => {
  it("queries with the message on one line, and not at all for an empty message", () => {
    expect(webSearchQuery("  météo\n à  Paris ")).toEqual(Option.some("météo à Paris"))
    expect(webSearchQuery(" \n ")).toEqual(Option.none())
    expect(Option.getOrThrow(webSearchQuery("x".repeat(1_000))).length).toBe(400)
  })

  it("keeps distinct http(s) results in order, up to the limit", () => {
    const results = webSearchResults([
      { url: "https://a.example/", title: "A", content: "  first\nresult " },
      { url: "https://a.example/", title: "A again", content: "duplicate" },
      { url: "javascript:alert(1)", title: "bad", content: "" },
      { url: "https://b.example/", title: null, content: null },
      { url: "https://c.example/", title: "C" },
    ], 2)
    expect(results).toEqual([
      { url: "https://a.example/", title: "A", snippet: "first result" },
      { url: "https://b.example/", title: "https://b.example/", snippet: "" },
    ])
  })

  it("tells the model the numbered results, a search that found nothing, or a failure", () => {
    const found = webSearchNote({
      _tag: "Found",
      query: "magnitude",
      results: [{ title: "Magnitude", url: "https://magnitude.dev/", snippet: "Run models locally." }],
    }, "2026-12-20")
    expect(found).toContain('[Web search results for "magnitude", retrieved 2026-12-20]')
    expect(found).toContain("[1] Magnitude\nURL: https://magnitude.dev/\nRun models locally.")
    expect(webSearchNote({ _tag: "Found", query: "q", results: [] }, "2026-12-20")).toContain("found no results")
    expect(webSearchNote({ _tag: "Failed", query: "q", message: "SearXNG answered with HTTP 500." }, "2026-12-20"))
      .toContain("failed: SearXNG answered with HTTP 500.")
    expect(webSearchNote({ _tag: "Disabled" }, "2026-12-20")).toBeUndefined()
  })

  it("adds the results to the message the response answers only, keeping the history before it as sent", async () => {
    const time = started(newId(), 0).time
    const history: ReadonlyArray<ChatMessage> = [
      { _tag: "user", id: newId(), text: "Hello", attachments: [], time },
      { _tag: "user", id: newId(), text: "What's new?", attachments: [], time },
    ]
    const request = await Effect.runPromise(buildRequest(history, started(newId(), 3), { webSearch: "[results]" }))
    expect(request.messages[1]).toMatchObject({ role: "user", content: "Hello" })
    expect(request.messages.at(-1)).toMatchObject({ role: "user", content: "[results]\n\nWhat's new?" })
    const plain = await Effect.runPromise(buildRequest(history, started(newId(), 3)))
    expect(plain.messages.at(-1)).toMatchObject({ role: "user", content: "What's new?" })
  })
})
