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

// Web search for Chat through a SearXNG instance the user runs. The instance, and whether Chat may use
// it, are saved in config.json; a chat asks for a search per response, and the response's request then
// carries the results for the message it answers.

/** One result as the model is shown it. */
export interface WebSearchResult {
  readonly title: string
  readonly url: string
  readonly snippet: string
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

/** The query sent for a message: its text on one line, no longer than SearXNG needs. */
export const webSearchQuery = (text: string): Option.Option<string> =>
  Option.liftPredicate(clean(text, MAX_QUERY_CHARS), (query) => query.length > 0)

/** The instance's search endpoint for a query; the instance address may carry a path, such as `/searx`. */
export const searchEndpoint = (instance: string) => `${instance.replace(/\/+$/, "")}/search`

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

    const run = (instance: WebSearchSettings, query: string) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.get(searchEndpoint(instance.url)).pipe(
          HttpClientRequest.setUrlParams({ q: query, format: "json" }),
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
        run(instance, "SearXNG").pipe(
          Effect.map((results) => ({ results: results.length })),
          Effect.mapError((failure) => new ServerSettingsFailed({ message: failure.message }))
        ),
      search: (text) =>
        Effect.gen(function* () {
          const saved = yield* settings.pipe(Effect.orElseSucceed(() => DEFAULT_WEB_SEARCH_SETTINGS))
          const query = webSearchQuery(text)
          if (!saved.enabled || Option.isNone(query)) return { _tag: "Disabled" } as const
          return yield* run(saved, query.value).pipe(
            Effect.map((results): WebSearchOutcome => ({ _tag: "Found", query: query.value, results })),
            Effect.catchAll((failure) => Effect.succeed<WebSearchOutcome>({ _tag: "Failed", query: query.value, message: failure.message }))
          )
        }),
    })
  })
)
