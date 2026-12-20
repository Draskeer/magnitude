import { Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { type ChatMessage, WebSearchSettings, webSearchUrlProblem } from "@magnitudedev/acn-protocol"
import { newId, started } from "./chat/chat.test-support"
import { buildRequest, webSearchNote } from "./chat/request"
import { consentCookieFor, htmlToText, isPublicAddress, pageUrlProblem, readPage } from "./page-reader"
import { channelId, channelName, channelVideos, embeddedJson, feedVideos, videoListText, watchPageText } from "./youtube-page"
import { asksBeyondLinks, messageLinks, searchEndpoint, searchParams, webSearchPlan, webSearchQuery, webSearchResults, withoutLinks } from "./web-search"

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

  it("searches the subject of a message, without the way it is asked or its punctuation", () => {
    const query = (text: string, news = false) => Option.getOrThrow(webSearchQuery(text, news))
    expect(query("tu peux regarder les news d'aujourd'hui du parisien ?", true)).toBe("le parisien")
    expect(query("Quelles sont les actualités du jour ?", true)).toBe("France")
    expect(query("Peux-tu me trouver des annonces d'appartements à louer à Paris, stp ?")).toBe("annonces d'appartements à louer à Paris")
    expect(query("Dis-moi quel est le prix du Bitcoin")).toBe("le prix du Bitcoin")
    expect(query("Can you search for the latest Node.js release?", true)).toBe("Node.js release")
    expect(query("Python 3.13 nouveautés")).toBe("Python 3.13 nouveautés")
    // A message that is nothing but its request is searched as written.
    expect(query("tu peux regarder ?")).toBe("tu peux regarder")
  })

  it("plans a recent news search when a message asks for news, and a general one otherwise", () => {
    const plan = (text: string, category: "auto" | "general" | "news" = "auto") => Option.getOrThrow(webSearchPlan(text, { category, language: "fr" }))
    expect(plan("les actualités du jour sur le Parisien")).toMatchObject({ category: "news", timeRange: "day" })
    expect(plan("Quelles sont les dernières infos de cette semaine ?")).toMatchObject({ category: "news", timeRange: "week" })
    expect(plan("annonces appartement à louer Paris")).toMatchObject({ category: "general", timeRange: undefined })
    expect(plan("les actualités du jour", "general")).toMatchObject({ category: "general", timeRange: undefined })
    expect(plan("prix du Bitcoin", "news")).toMatchObject({ category: "news", timeRange: undefined })
    expect(searchParams({ query: "le parisien", category: "news", timeRange: "day" }, "fr")).toEqual({
      q: "le parisien", format: "json", categories: "news", language: "fr", time_range: "day",
    })
    expect(searchParams({ query: "x", category: "general", timeRange: undefined }, "all")).not.toHaveProperty("time_range")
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
      { url: "https://a.example/", title: "A", snippet: "first result", page: undefined },
      { url: "https://b.example/", title: "https://b.example/", snippet: "", page: undefined },
    ])
  })

  it("tells the model today's date and the numbered results, their page text when read, a search that found nothing, or a failure", () => {
    const found = webSearchNote({
      _tag: "Found",
      links: [],
      query: "magnitude",
      results: [
        { title: "Magnitude", url: "https://magnitude.dev/", snippet: "Run models locally.", page: "Magnitude runs open models on your own GPUs." },
        { title: "Other", url: "https://other.example/", snippet: "A snippet.", page: undefined },
      ],
    }, "2026-12-20")
    expect(found).toContain("[Today is 2026-12-20.]")
    expect(found).toContain('[Web search results for "magnitude":]')
    expect(found).toContain("[1] Magnitude\nURL: https://magnitude.dev/\nPage content:\nMagnitude runs open models on your own GPUs.")
    expect(found).toContain("[2] Other\nURL: https://other.example/\nSnippet: A snippet.")
    expect(found).toContain("cite each source you use as [n]")
    expect(webSearchNote({ _tag: "Found", links: [], query: "q", results: [] }, "2026-12-20")).toContain("found no results")
    expect(webSearchNote({ _tag: "Failed", links: [], query: "q", message: "SearXNG answered with HTTP 500." }, "2026-12-20"))
      .toContain("failed: SearXNG answered with HTTP 500.")
    expect(webSearchNote({ _tag: "Disabled" }, "2026-12-20")).toBeUndefined()
  })

  it("numbers the message's links first, says plainly when one could not be read, and numbers results after them", () => {
    const note = webSearchNote({
      _tag: "Found",
      links: [
        { url: "https://www.youtube.com/@tcqr/videos", read: { _tag: "Read", text: "YouTube channel « TCQR »: its videos, newest first\n1. Video" } },
        { url: "https://blocked.example/", read: { _tag: "Unread", reason: "the site refused automated reading (HTTP 403)" } },
      ],
      query: "tcqr garage",
      results: [{ title: "Result", url: "https://r.example/", snippet: "s", page: undefined }],
    }, "2026-12-20")
    expect(note).toContain("The links in the message were read:")
    expect(note).toContain("[1] Link from the message\nURL: https://www.youtube.com/@tcqr/videos\nPage content:\nYouTube channel « TCQR »")
    expect(note).toContain("[2] Link from the message\nURL: https://blocked.example/\nCould not be read: the site refused automated reading (HTTP 403). Its content is unknown: do not guess it.")
    expect(note).toContain("[3] Result\nURL: https://r.example/")
    const nothing = webSearchNote({ _tag: "Found", links: [{ url: "https://x.example/", read: { _tag: "Unread", reason: "it did not answer within 8 seconds" } }], query: undefined, results: [] }, "2026-12-20")
    expect(nothing).toContain("Nothing could be read")
    expect(nothing).not.toContain("Web search")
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

describe("reading result pages", () => {
  it("treats only public internet addresses as public", () => {
    for (const address of ["93.184.216.34", "2606:4700::6810:84e5", "8.8.8.8"]) expect(isPublicAddress(address)).toBe(true)
    for (const address of [
      "127.0.0.1", "10.0.0.1", "172.16.5.4", "172.31.255.255", "192.168.1.10", "169.254.169.254", "100.64.0.1",
      "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fd00::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2002:c0a8:101::1", "localhost", "not-an-ip",
    ]) expect(isPublicAddress(address), address).toBe(false)
  })

  it("refuses page addresses that are not public http(s)", () => {
    expect(pageUrlProblem(new URL("https://www.leparisien.fr/"))).toBeUndefined()
    for (const address of [
      "http://127.0.0.1:8888/", "http://localhost/", "http://[::1]/", "http://2130706433/", "http://0x7f.1/",
      "http://192.168.1.1/admin", "file:///etc/passwd", "ftp://example.org/", "http://user:pass@example.org/",
      "http://printer.local/", "http://metadata.google.internal/",
    ]) expect(pageUrlProblem(new URL(address)), address).toBeDefined()
  })

  it("reads nothing from a private address, even when asked", async () => {
    expect(await Effect.runPromise(readPage("http://127.0.0.1:8888/", { language: "fr", acceptConsent: true }))).toMatchObject({ _tag: "Unread", reason: "its address is not a public web address" })
    expect(await Effect.runPromise(readPage("http://169.254.169.254/latest/meta-data/", { language: "fr", acceptConsent: true }))).toMatchObject({ _tag: "Unread" })
    expect(await Effect.runPromise(readPage("http://localtest.me:8888/", { language: "fr", acceptConsent: true }))).toMatchObject({ _tag: "Unread" })
  })

  it("keeps a page's readable prose, without scripts, styles, navigation or tags", () => {
    const html = `<!doctype html><html><head><title>t</title><style>.a{color:red}</style><script>var secret = 1</script></head>
      <body><nav><a href="/">Accueil</a> <a href="/sport">Sport</a></nav><header>Le Parisien — Menu</header>
      <main><h1>Grève des transports : ce qu'il faut savoir ce vendredi</h1>
      <p>La RATP annonce un trafic très perturbé sur plusieurs lignes de métro &amp; de RER ce vendredi.</p>
      <p>Court.</p><form>Recherche</form></main><footer>Mentions légales et conditions générales d'utilisation du site</footer></body></html>`
    const text = htmlToText(html)
    expect(text).toContain("Grève des transports : ce qu'il faut savoir ce vendredi")
    expect(text).toContain("La RATP annonce un trafic très perturbé sur plusieurs lignes de métro & de RER ce vendredi.")
    for (const absent of ["secret", "color", "Accueil", "Menu", "Mentions légales", "Court.", "<"]) expect(text).not.toContain(absent)
    expect(htmlToText(`<p>${"mot ".repeat(1_000)}</p>`).length).toBeLessThanOrEqual(1_500)
  })
})

describe("links in the message", () => {
  it("finds up to three http(s) links, without the punctuation around them", () => {
    expect(messageLinks("liste moi les videos sur ce lien : https://www.youtube.com/@tcqr/videos.")).toEqual(["https://www.youtube.com/@tcqr/videos"])
    expect(messageLinks("(voir https://fr.wikipedia.org/wiki/Paris_(France)) et https://a.example/x?y=1, puis ftp://no.example")).toEqual([
      "https://fr.wikipedia.org/wiki/Paris_(France)", "https://a.example/x?y=1",
    ])
    expect(messageLinks("https://a.example/ https://b.example/ https://a.example/ https://c.example/ https://d.example/")).toHaveLength(3)
    expect(messageLinks("pas de lien ici")).toEqual([])
  })

  it("searches beside the links only when the message asks about more than them", () => {
    expect(asksBeyondLinks(withoutLinks("nan mais toi fait une recherche et liste moi les videos sur ce lien : https://www.youtube.com/@tcqr/videos"))).toBe(false)
    expect(asksBeyondLinks(withoutLinks("résume-moi cette page https://example.org/article"))).toBe(false)
    expect(asksBeyondLinks(withoutLinks("compare https://example.org/offre avec les prix des concurrents en 2026"))).toBe(true)
  })
})

describe("consent cookies", () => {
  it("are sent only to the hosts of their own domains", () => {
    for (const host of ["www.youtube.com", "youtube.com", "m.youtube.com", "www.google.com", "news.google.com", "www.google.fr"]) {
      expect(consentCookieFor(host), host).toBe("SOCS=CAI")
    }
    for (const host of ["youtube.com.evil.example", "notyoutube.com", "www.google.com.example", "example.org", "consent.example"]) {
      expect(consentCookieFor(host), host).toBeUndefined()
    }
  })
})

describe("YouTube pages", () => {
  const lockup = (id: string, title: string, duration: string, views: string, age: string) => ({
    richItemRenderer: { content: { lockupViewModel: {
      contentId: id,
      contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: duration } }] } }] } },
      metadata: { lockupMetadataViewModel: {
        title: { content: title },
        metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: views } }, { text: { content: age } }] }] } },
      } },
    } } },
  })
  const initialData = {
    metadata: { channelMetadataRenderer: { title: "TCQR", externalId: "UCDbC6tVdvOdvxk7vspAZc1w" } },
    contents: [lockup("JI8wt0YYwxM", "CE TMAX 560 À PRIX CASSÉ", "1:08:25", "156 k", "il y a 9 h"), lockup("sriOsROfuBM", "LE 4X4 LE PLUS FOU", "1:00:44", "448 k", "il y a 7 j")],
  }
  const html = `<html><script>var ytInitialData = ${JSON.stringify(initialData)};</script><script>var other = {"a":"}"};</script></html>`

  it("lists a channel's videos from the data its page embeds", () => {
    const data = embeddedJson(html, "ytInitialData")
    expect(channelName(data)).toBe("TCQR")
    expect(channelVideos(data)).toEqual([
      { id: "JI8wt0YYwxM", title: "CE TMAX 560 À PRIX CASSÉ", details: "156 k · il y a 9 h", duration: "1:08:25" },
      { id: "sriOsROfuBM", title: "LE 4X4 LE PLUS FOU", details: "448 k · il y a 7 j", duration: "1:00:44" },
    ])
    expect(videoListText("Videos", channelVideos(data), 4_000)).toBe(
      "Videos\n1. CE TMAX 560 À PRIX CASSÉ (1:08:25) — 156 k · il y a 9 h — https://www.youtube.com/watch?v=JI8wt0YYwxM\n" +
      "2. LE 4X4 LE PLUS FOU (1:00:44) — 448 k · il y a 7 j — https://www.youtube.com/watch?v=sriOsROfuBM",
    )
    expect(channelId(`"externalId":"UCDbC6tVdvOdvxk7vspAZc1w"`)).toBe("UCDbC6tVdvOdvxk7vspAZc1w")
    expect(embeddedJson("<html>no data</html>", "ytInitialData")).toBeUndefined()
  })

  it("lists a channel's videos from its RSS feed, and reads a video's details", () => {
    const feed = `<feed><entry><yt:videoId>JI8wt0YYwxM</yt:videoId><title>CE TMAX &amp; co</title><published>2026-12-20T12:00:00+00:00</published></entry></feed>`
    expect(feedVideos(feed)).toEqual([{ id: "JI8wt0YYwxM", title: "CE TMAX & co", details: "published 2026-12-20", duration: undefined }])
    expect(watchPageText({ videoDetails: { title: "T", author: "TCQR", lengthSeconds: "4105", viewCount: "156000", shortDescription: "Desc" } }, 4_000))
      .toBe("YouTube video: T\nChannel: TCQR\nLength: 1:08:25\nViews: 156,000\nDescription:\nDesc")
  })
})
