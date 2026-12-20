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
import { readPage } from "./page-reader"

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

/** What a search for a response found: nothing asked of a disabled instance, its results, or why it failed. */
export type WebSearchOutcome =
  | { readonly _tag: "Disabled" }
  | { readonly _tag: "Found"; readonly query: string; readonly results: ReadonlyArray<WebSearchResult> }
  | { readonly _tag: "Failed"; readonly query: string; readonly message: string }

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
  "aide[- ]moi (?:à|a)", "fais(?: une)? recherches?(?: sur)?", "rechercher", "sur (?:le web|internet)",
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
 * The query sent for a message: its subject, without the way it was asked, the punctuation or, for a
 * news search, the words that only say it wants news. A message that is nothing but its request is sent
 * as written.
 */
export const webSearchQuery = (text: string, news = false, language = "fr"): Option.Option<string> => {
  const original = clean(text.replace(/[?!¿¡«»"“”()[\]{}…;,]/g, " "), MAX_QUERY_CHARS)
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
            ? Effect.map(readPage(result.url, instance.language), (page) => ({ ...result, page: Option.getOrUndefined(page) }))
            : Effect.succeed(result),
          { concurrency: "unbounded" }
        )
      })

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
          Effect.map((results) => ({ results: results.length, pagesRead: results.filter((result) => result.page !== undefined).length })),
          Effect.mapError((failure) => new ServerSettingsFailed({ message: failure.message }))
        ),
      search: (text) =>
        Effect.gen(function* () {
          const saved = yield* settings.pipe(Effect.orElseSucceed(() => DEFAULT_WEB_SEARCH_SETTINGS))
          const plan = webSearchPlan(text, saved)
          if (!saved.enabled || Option.isNone(plan)) return { _tag: "Disabled" } as const
          return yield* run(saved, plan.value).pipe(
            Effect.map((results): WebSearchOutcome => ({ _tag: "Found", query: plan.value.query, results })),
            Effect.catchAll((failure) => Effect.succeed<WebSearchOutcome>({ _tag: "Failed", query: plan.value.query, message: failure.message }))
          )
        }),
    })
  })
)
