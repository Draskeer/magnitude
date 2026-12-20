import { FileSystem, HttpClient, HttpClientRequest } from "@effect/platform"
import { Context, Duration, Effect, Layer, Option, Schema } from "effect"
import {
  Configuration,
  DEFAULT_WEB_SEARCH_SETTINGS,
  ServerSettingsFailed,
  WebSearchSettings,
  type WebSearchTestResult,
} from "@magnitudedev/acn-protocol"
import { GlobalStorage, MagnitudeConfigSchema, makeConfigStorage, readStructuredFile } from "@magnitudedev/storage"
import { AcnChanges } from "./changes"
import { MAX_PAGE_TEXT_CHARS, readPage, type PageRead } from "./page-reader"
import { renderPage, systemBrowser } from "./page-renderer"

// Web search for Chat through a SearXNG instance the user runs. The instance, and whether Chat may use
// it, are saved in config.json; a chat asks for a search per response, and the response's request then
// carries the results for the message it answers: the text of the first pages when they can be read,
// else SearXNG's snippets.

/** One result as the model is shown it: its page's readable text when it was read. */
export interface WebSearchResult {
  readonly title: string
  readonly url: string
  readonly snippet: string
  readonly page: string | undefined
}

/** A link from the message, read directly: its text, or why it could not be read. */
export interface WebSearchLink {
  readonly url: string
  readonly read: PageRead
}

/**
 * What a response's search found: nothing asked (web search disabled, or nothing to search), or the
 * links of the message as read and the search's results, or why the search failed.
 */
export type WebSearchOutcome =
  | { readonly _tag: "Disabled" }
  | {
      readonly _tag: "Found"
      readonly links: ReadonlyArray<WebSearchLink>
      /** Absent when the message is about its links only and no search ran. */
      readonly query: string | undefined
      readonly results: ReadonlyArray<WebSearchResult>
    }
  | { readonly _tag: "Failed"; readonly links: ReadonlyArray<WebSearchLink>; readonly query: string; readonly message: string }

export interface WebSearchApi {
  readonly settings: Effect.Effect<WebSearchSettings, ServerSettingsFailed>
  readonly save: (settings: WebSearchSettings) => Effect.Effect<WebSearchSettings, ServerSettingsFailed>
  /** One search with these settings, saved or not, so Settings can tell whether the instance answers. */
  readonly test: (settings: WebSearchSettings) => Effect.Effect<WebSearchTestResult, ServerSettingsFailed>
  /** A search with the saved settings. It never fails: a failure is an outcome the response tells the model. */
  readonly search: (query: string) => Effect.Effect<WebSearchOutcome>
}
export class WebSearch extends Context.Tag("WebSearch")<WebSearch, WebSearchApi>() {}

const SEARCH_TIMEOUT = Duration.seconds(10)
const MAX_QUERY_CHARS = 400
const MAX_TITLE_CHARS = 200
const MAX_SNIPPET_CHARS = 600

/** SearXNG's JSON answer, as far as Chat reads it; any other field is ignored. */
const SearxngResponse = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      title: Schema.optional(Schema.NullOr(Schema.String)),
      content: Schema.optional(Schema.NullOr(Schema.String)),
    })
  ),
})

const decodeSettings = Schema.decodeUnknownOption(WebSearchSettings)
const encodeSettings = Schema.encodeSync(WebSearchSettings)

const clean = (text: string, max: number) => {
  const collapsed = text.replace(/\s+/g, " ").trim()
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1).trimEnd()}…`
}

/** A pattern matching whole words only, accented letters included. */
const words = (source: string, flags = "giu") => new RegExp(`(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`, flags)

// How a message asks for something rather than what it asks about. They are removed from the query,
// longest first, so SearXNG matches on the subject alone.
const REQUEST_WORDS = words([
  "est[- ]ce (?:que|qu'il y a|qu’il y a)", "qu['’]est[- ]ce (?:que|qu'il y a|qu’il y a)", "y a[- ]t[- ]il", "il y a",
  "(?:tu|vous) (?:peux|pourrais|pouvez|pourriez|veux|voudrais)(?: bien)?", "(?:peux|pourrais|pouvez|pourriez)[- ](?:tu|vous)(?: bien)?",
  "s['’]il (?:te|vous) pla[iî]t", "stp", "svp", "merci(?: beaucoup| d['’]avance)?",
  "j['’]aimerais(?: bien)?(?: savoir)?", "je (?:voudrais|veux|souhaite)(?: savoir)?", "j['’]ai besoin (?:de|d['’])",
  "aide[- ]moi (?:à|a)", "fai[st](?: une)? recherches?(?: sur)?", "rechercher", "sur (?:le web|internet)",
  "(?:liste|lister|ouvre|ouvrir)(?:[- ](?:moi|nous))?", "(?:résume|explique|analyse|lis)[- ](?:moi|nous)", "résumer|expliquer|analyser",
  "(?:sur|dans|de|à|a) (?:ce|cette|cet|le|la) (?:lien|page|url|site|adresse)", "(?:ce|cette) (?:lien|page|url)", "voici", "nan|mais|toi|alors|ok|et",
  "(?:regarde|regarder|cherche|chercher|trouve|trouver|dis|dire|donne|donner|montre|montrer|fais|faire)(?:[- ](?:moi|nous))?",
  "quel(?:le)?s? (?:sont|est)", "quoi",
  "can you", "could you", "would you", "please", "search(?: for)?", "look(?: up| for)?", "find(?: me)?",
  "tell me", "show me", "give me", "i (?:want|need|would like)(?: to)?", "what (?:are|is)", "what['’]s",
].join("|"))

// Words a query can start with that are left over once the request is removed. Articles stay: they
// are part of names such as « Le Parisien ».
const LEADING_FILLER = new RegExp(`^${words("me|m['’]|moi|nous|toi|de|des|du|d['’]|un|une|sur|pour|à|a|au|aux|the|for|about|some|any", "iu").source}\\s*`, "iu")

// What makes a message ask for news, and how far back it looks.
const NEWS_WORDS = words(
  "news|actus?|actualit[ée]s?|infos?|informations|aujourd['’]hui|ce matin|ce soir|hier|derni[èe]re?s?|derniers?|r[ée]cent(?:e|es|s)?|en ce moment|cette semaine|ce mois|quoi de neuf|breaking|headlines?|today|latest|this week|this month",
  "iu",
)
const WEEK_WORDS = words("cette semaine|semaine|this week|week", "iu")
const MONTH_WORDS = words("ce mois|mois|this month|month", "iu")
// Words that only say a message wants news, or when: a news search's category and time range say it
// instead, and SearXNG's news engines find fewer articles with them in the query.
const NEWS_ONLY_WORDS = words(
  "d['’]aujourd['’]hui|aujourd['’]hui|ce matin|ce soir|du jour|de la semaine|en ce moment|cette semaine|ce mois|today|this week|this month|derni[èe]re?s?|derniers?|latest|news|actus?|actualit[ée]s?|infos?|informations|nouvelles|headlines?|breaking|quoi de neuf",
)

/** What a news search looks for when a message names no subject: the main news in its language. */
const NEWS_WITHOUT_SUBJECT: Readonly<Record<string, string>> = { fr: "France", en: "world" }

/**
 * The subject of a message: what is left without the way it was asked, the punctuation or, for a news
 * search, the words that only say it wants news. It may be nothing.
 */
const subjectOf = (text: string, news: boolean): string => {
  let query = text.replace(REQUEST_WORDS, " ")
  if (news) query = query.replace(NEWS_ONLY_WORDS, " ")
  query = query.replace(/[?!¿¡«»"“”()[\]{}…;:,]/g, " ").replace(/(?<![\p{L}\p{N}])[.'’-]+|[.'’-]+(?![\p{L}\p{N}])/gu, " ")
  query = clean(query, MAX_QUERY_CHARS)
  // An article left before a preposition belonged to a removed word (« les [news] du Parisien »).
  query = query.replace(/^(?:le|la|les|l['’]|the)\s*(?=(?:du|de|des|d['’]|of)(?![\p{L}\p{N}]))/iu, "")
  // « les news du Parisien » asks about Le Parisien: a news subject keeps its article.
  if (news) query = query.replace(/^du\s+/iu, "le ").replace(/^des\s+/iu, "les ")
  for (let previous = ""; previous !== query;) {
    previous = query
    const leading = LEADING_FILLER.exec(query)
    if (leading && leading[0].length < query.length) query = query.slice(leading[0].length).trimStart()
  }
  // Nothing but articles and prepositions is no subject.
  if (/^(?:(?:le|la|les|l['’]|the|du|de|des|d['’]|un|une|a|an|of)(?:\s+|$))+$/iu.test(query)) query = ""
  return query
}

/** The query sent for a message: its subject, else the main news for a news search, else the message as written. */
export const webSearchQuery = (text: string, news = false, language = "fr"): Option.Option<string> => {
  const query = subjectOf(text, news)
  const original = clean(text.replace(/[?!¿¡«»"“”()[\]{}…;,]/g, " "), MAX_QUERY_CHARS)
  const subjectless = news ? NEWS_WITHOUT_SUBJECT[language.slice(0, 2)] : undefined
  const chosen = query.length > 0 ? query : subjectless ?? original
  return Option.liftPredicate(chosen, (value) => value.length > 0)
}

/** How one message is searched: its query, SearXNG category and, for news, how recent. */
export interface WebSearchPlan {
  readonly query: string
  readonly category: "general" | "news"
  readonly timeRange: "day" | "week" | "month" | undefined
}

/** The search a message makes under these settings, or none for a message with nothing to search. */
export const webSearchPlan = (
  text: string,
  settings: Pick<WebSearchSettings, "category" | "language">,
): Option.Option<WebSearchPlan> => {
  const asksNews = NEWS_WORDS.test(text)
  const news = settings.category === "news" || (settings.category === "auto" && asksNews)
  const timeRange = !news || !asksNews ? undefined : MONTH_WORDS.test(text) ? "month" : WEEK_WORDS.test(text) ? "week" : "day"
  return Option.map(
    webSearchQuery(text, news, settings.language),
    (query): WebSearchPlan => ({ query, category: news ? "news" : "general", timeRange }),
  )
}

const MAX_LINKS = 3
/** How much of a link the user gave is kept: more than a search result's, since it is the page asked about. */
export const MAX_LINK_TEXT_CHARS = 4 * MAX_PAGE_TEXT_CHARS
const LINK_TIMEOUT_MS = 8_000

const LINK = /\bhttps?:\/\/[^\s<>"'`]+/gi

/** The http(s) links in a message, without the punctuation that ends a sentence around them, at most 3. */
export const messageLinks = (text: string): ReadonlyArray<string> => {
  const links: Array<string> = []
  for (const [match] of text.matchAll(LINK)) {
    let link = match.replace(/[.,;:!?»”’]+$/u, "")
    // A closing parenthesis or bracket belongs to the link only when it opens one too.
    while (/[)\]]$/.test(link) && (link.match(/[([]/g)?.length ?? 0) < (link.match(/[)\]]/g)?.length ?? 0)) link = link.slice(0, -1)
    try {
      const normalized = new URL(link).href
      if (!links.includes(normalized)) links.push(normalized)
    } catch {
      // Not an address after all.
    }
    if (links.length >= MAX_LINKS) break
  }
  return links
}

/** A message without its links. */
export const withoutLinks = (text: string) => text.replace(LINK, " ")

const STOP_WORDS = new Set([
  "les", "des", "une", "sur", "dans", "pour", "avec", "par", "que", "qui", "quoi", "est", "sont", "son", "ses", "leur", "leurs",
  "cette", "ces", "tout", "tous", "the", "and", "for", "with", "this", "that", "from", "about", "all", "its", "are",
])

/**
 * Whether a message asks about more than its links: what is left once the way it asks is removed holds
 * at least three words that carry meaning (« les vidéos » is about the link; « compare avec les prix
 * des concurrents en 2026 » asks for a search too).
 */
export const asksBeyondLinks = (text: string): boolean =>
  subjectOf(text, false).split(/\s+/).filter((word) => word.length >= 3 && !STOP_WORDS.has(word.toLowerCase())).length >= 3

/** The instance's search endpoint for a query; the instance address may carry a path, such as `/searx`. */
export const searchEndpoint = (instance: string) => `${instance.replace(/\/+$/, "")}/search`

/** The search parameters SearXNG is sent for a plan. */
export const searchParams = (plan: WebSearchPlan, language: string): Record<string, string> => ({
  q: plan.query,
  format: "json",
  categories: plan.category,
  language,
  ...(plan.timeRange === undefined ? {} : { time_range: plan.timeRange }),
})

/** The results worth showing: distinct http(s) addresses, in SearXNG's order, at most `max`. */
export const webSearchResults = (
  results: Schema.Schema.Type<typeof SearxngResponse>["results"],
  max: number
): ReadonlyArray<WebSearchResult> => {
  const seen = new Set<string>()
  const shown: Array<WebSearchResult> = []
  for (const result of results) {
    if (shown.length >= max) break
    if (!/^https?:\/\//i.test(result.url) || seen.has(result.url)) continue
    seen.add(result.url)
    shown.push({
      url: result.url,
      title: clean(result.title ?? "", MAX_TITLE_CHARS) || result.url,
      snippet: clean(result.content ?? "", MAX_SNIPPET_CHARS),
      page: undefined,
    })
  }
  return shown
}

/** Why a search failed, in words that never repeat the query or the full request address. */
class SearchFailed extends Schema.TaggedError<SearchFailed>()("SearchFailed", { message: Schema.String }) {}

export const WebSearchLive = Layer.effect(
  WebSearch,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const storage = yield* GlobalStorage
    const changes = yield* AcnChanges
    const http = yield* HttpClient.HttpClient
    const config = yield* makeConfigStorage()

    // Settings that are missing, or that a hand edit made unreadable, are the defaults.
    const settings: Effect.Effect<WebSearchSettings, ServerSettingsFailed> = readStructuredFile(
      storage.paths.configFile,
      MagnitudeConfigSchema.pick("webSearch")
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.map((result) =>
        result._tag === "Present"
          ? Option.getOrElse(Option.flatMap(result.value.webSearch, decodeSettings), () => DEFAULT_WEB_SEARCH_SETTINGS)
          : DEFAULT_WEB_SEARCH_SETTINGS
      ),
      Effect.mapError(() => new ServerSettingsFailed({ message: "The saved web search settings could not be read." }))
    )

    const query = (instance: WebSearchSettings, plan: WebSearchPlan) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.get(searchEndpoint(instance.url)).pipe(
          HttpClientRequest.setUrlParams(searchParams(plan, instance.language)),
          HttpClientRequest.acceptJson
        )
        const response = yield* http.execute(request).pipe(
          Effect.mapError(() => new SearchFailed({ message: `SearXNG at ${instance.url} could not be reached. Check that it is running.` }))
        )
        if (response.status === 403) {
          return yield* new SearchFailed({
            message: "SearXNG refused to answer in JSON (HTTP 403). Add json to search.formats in its settings.yml, then restart it.",
          })
        }
        if (response.status < 200 || response.status >= 300) {
          return yield* new SearchFailed({ message: `SearXNG answered with HTTP ${response.status}.` })
        }
        const body = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknown(SearxngResponse)),
          Effect.mapError(() => new SearchFailed({ message: "SearXNG's answer was not the JSON search results Magnitude expects." }))
        )
        return webSearchResults(body.results, instance.maxResults)
      }).pipe(
        Effect.scoped,
        Effect.timeoutFail({
          duration: SEARCH_TIMEOUT,
          onTimeout: () => new SearchFailed({ message: "SearXNG did not answer within 10 seconds." }),
        })
      )

    // How pages are read under these settings: plainly, and rendered in this machine's browser when the
    // settings ask for it; a link the user gave is given more room in the browser too.
    const reading = (instance: WebSearchSettings, maxChars = MAX_PAGE_TEXT_CHARS) => ({
      language: instance.language,
      acceptConsent: instance.acceptConsent,
      render: {
        mode: instance.renderPages,
        page: (url: string) => renderPage(url, { maxChars, timeoutMs: instance.renderTimeoutSeconds * 1_000, acceptConsent: instance.acceptConsent }),
      },
    })

    // A news search that finds nothing recent searches the general web instead. The first pages are
    // then read side by side; a page that can't be read keeps its snippet.
    const run = (instance: WebSearchSettings, plan: WebSearchPlan) =>
      Effect.gen(function* () {
        const found = yield* query(instance, plan)
        const results = found.length === 0 && plan.category === "news"
          ? yield* query(instance, { ...plan, category: "general", timeRange: undefined })
          : found
        return yield* Effect.forEach(
          results,
          (result, index) => index < instance.readPages
            ? Effect.map(readPage(result.url, reading(instance)), (page) => ({ ...result, page: page._tag === "Read" ? page.text : undefined }))
            : Effect.succeed(result),
          { concurrency: "unbounded" }
        )
      })

    // A link the user gave is the page they ask about: it is read with more time and room than a result.
    const readLinks = (instance: WebSearchSettings, links: ReadonlyArray<string>) =>
      Effect.forEach(
        links,
        (url) => Effect.map(
          readPage(url, { ...reading(instance, MAX_LINK_TEXT_CHARS), maxChars: MAX_LINK_TEXT_CHARS, timeoutMs: LINK_TIMEOUT_MS }),
          (read): WebSearchLink => ({ url, read }),
        ),
        { concurrency: "unbounded" }
      )

    return WebSearch.of({
      settings,
      save: (next) =>
        config.update((current) => ({ ...current, webSearch: Option.some(encodeSettings(next)) })).pipe(
          Effect.mapError(() => new ServerSettingsFailed({
            message: "The web search settings could not be saved. Check access to the Magnitude configuration and try again.",
          })),
          Effect.zipRight(changes.publish({ operation: Configuration.getWebSearch._tag })),
          Effect.as(next)
        ),
      test: (instance) =>
        run(instance, { query: "SearXNG", category: "general", timeRange: undefined }).pipe(
          Effect.map((results) => ({
            results: results.length,
            pagesRead: results.filter((result) => result.page !== undefined).length,
            browser: instance.renderPages === "off" ? null : systemBrowser()?.name ?? null,
          })),
          Effect.mapError((failure) => new ServerSettingsFailed({ message: failure.message }))
        ),
      search: (text) =>
        Effect.gen(function* () {
          const saved = yield* settings.pipe(Effect.orElseSucceed(() => DEFAULT_WEB_SEARCH_SETTINGS))
          if (!saved.enabled) return { _tag: "Disabled" } as const
          // The links in the message are read directly. The rest of the message is searched only when
          // it asks about more than the links themselves.
          const links = messageLinks(text)
          const rest = withoutLinks(text)
          const plan = links.length === 0 || asksBeyondLinks(rest) ? webSearchPlan(rest, saved) : Option.none()
          if (links.length === 0 && Option.isNone(plan)) return { _tag: "Disabled" } as const
          const [read, searched] = yield* Effect.all([
            readLinks(saved, links),
            Option.match(plan, {
              onNone: () => Effect.succeed(undefined),
              onSome: (planned) => Effect.either(run(saved, planned)),
            }),
          ], { concurrency: "unbounded" })
          if (searched === undefined || Option.isNone(plan)) return { _tag: "Found", links: read, query: undefined, results: [] } satisfies WebSearchOutcome
          return searched._tag === "Right"
            ? { _tag: "Found", links: read, query: plan.value.query, results: searched.right } satisfies WebSearchOutcome
            : { _tag: "Failed", links: read, query: plan.value.query, message: searched.left.message } satisfies WebSearchOutcome
        }),
    })
  })
)
