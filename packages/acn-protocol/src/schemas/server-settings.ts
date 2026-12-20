import { Schema } from "effect"

const optional = <A, I, R>(schema: Schema.Schema<A, I, R>) => Schema.optionalWith(schema, { as: "Option", exact: true })

/** Where downloaded models are stored. The engine reads the folder once when the service starts. */
export const ModelStorageSettings = Schema.Struct({
  active: Schema.String,
  path: Schema.String,
  source: Schema.Literal("Default", "Configured"),
  defaultPath: Schema.String,
  warning: optional(Schema.String),
})
export type ModelStorageSettings = typeof ModelStorageSettings.Type

export const ModelStorageChange = Schema.Struct({ path: optional(Schema.String) })
export type ModelStorageChange = typeof ModelStorageChange.Type

export const DirectoryEntry = Schema.Struct({ name: Schema.String, path: Schema.String })
export const DirectoryListing = Schema.Struct({
  path: Schema.String,
  parent: optional(Schema.String),
  directories: Schema.Array(DirectoryEntry),
})
export type DirectoryListing = typeof DirectoryListing.Type

export const NetworkInterfaceAddress = Schema.Struct({
  name: Schema.String,
  address: Schema.String,
  kind: Schema.Literal("lan", "tailscale", "virtual"),
})
export type NetworkInterfaceAddress = typeof NetworkInterfaceAddress.Type

/**
 * The saved network access settings beside what the running service serves. `reachableAddresses` are the
 * addresses other devices can use now; `pending` means the saved settings apply only after a restart.
 * `container`: a container runs the service, and its environment and config.json set network access, not Settings.
 */
export const NetworkAccessSettings = Schema.Struct({
  enabled: Schema.Boolean,
  bind: optional(Schema.String),
  requireApiKey: Schema.Boolean,
  remoteApp: Schema.Boolean,
  apiKey: optional(Schema.String),
  interfaces: Schema.Array(NetworkInterfaceAddress),
  port: Schema.Int,
  reachableAddresses: Schema.Array(Schema.String),
  pending: Schema.Boolean,
  warning: optional(Schema.String),
  container: Schema.Boolean,
})
export type NetworkAccessSettings = typeof NetworkAccessSettings.Type

/** Whether first-run onboarding has been finished; absent from configuration means `Pending`. */
export const Onboarding = Schema.Literal("Pending", "Completed")
export type Onboarding = typeof Onboarding.Type
export const OnboardingSettings = Schema.Struct({ onboarding: Onboarding })
export type OnboardingSettings = typeof OnboardingSettings.Type

/** All interfaces, or one IP address of the machine running Magnitude. */
export const NetworkBind = Schema.Union(
  Schema.TaggedStruct("AllInterfaces", {}),
  Schema.TaggedStruct("Address", { address: Schema.String }),
)
export type NetworkBind = typeof NetworkBind.Type
export const NetworkAccessChange = Schema.Struct({
  enabled: optional(Schema.Boolean),
  bind: optional(NetworkBind),
  requireApiKey: optional(Schema.Boolean),
  remoteApp: optional(Schema.Boolean),
})
export type NetworkAccessChange = typeof NetworkAccessChange.Type

/** The machine running Magnitude: its OS, for commands run there. */
export const ServerMachine = Schema.Struct({
  platform: Schema.String,
})
export type ServerMachine = typeof ServerMachine.Type

/** Active GPU selection mode on the inference host. */
export const GpuDeviceMode = Schema.Literal("automatic", "custom")
export type GpuDeviceMode = typeof GpuDeviceMode.Type

/** Active GPU device selection on the inference host. */
export const GpuDevicesSettings = Schema.Struct({
  mode: GpuDeviceMode,
  deviceIds: Schema.Array(Schema.String),
})
export type GpuDevicesSettings = typeof GpuDevicesSettings.Type

export const GpuDevicesChange = Schema.Struct({
  mode: GpuDeviceMode,
  deviceIds: Schema.optionalWith(Schema.Array(Schema.String), { default: () => [] }),
})
export type GpuDevicesChange = typeof GpuDevicesChange.Type

/** Minutes a loaded model stays loaded without requests, or `null` to never unload automatically. */
export const ModelIdleTimeoutMinutes = Schema.NullOr(Schema.Int.pipe(Schema.between(1, 65_535)))
export type ModelIdleTimeoutMinutes = typeof ModelIdleTimeoutMinutes.Type

export const ModelIdleTimeoutSettings = Schema.Struct({
  minutes: ModelIdleTimeoutMinutes,
})
export type ModelIdleTimeoutSettings = typeof ModelIdleTimeoutSettings.Type

export const ModelIdleTimeoutChange = Schema.Struct({
  minutes: ModelIdleTimeoutMinutes,
})
export type ModelIdleTimeoutChange = typeof ModelIdleTimeoutChange.Type

const NonNegativeSafeInt = Schema.Number.pipe(
  Schema.int(),
  Schema.nonNegative(),
  Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)

/** Per-store memory ceiling and optional OS reserve. Absent fields mean automatic. */
export const StoreMemoryLimit = Schema.Struct({
  maxBytes: Schema.optional(NonNegativeSafeInt),
  reserveBytes: Schema.optional(NonNegativeSafeInt),
})
export type StoreMemoryLimit = typeof StoreMemoryLimit.Type

/** Active configured memory limits on the inference host. Empty object means automatic. */
export const MemoryLimitsSettings = Schema.Struct({
  host: Schema.optional(StoreMemoryLimit),
  vram: Schema.optional(StoreMemoryLimit),
  devices: Schema.optional(Schema.Record({ key: Schema.String, value: StoreMemoryLimit })),
})
export type MemoryLimitsSettings = typeof MemoryLimitsSettings.Type

export const MemoryLimitsChange = MemoryLimitsSettings
export type MemoryLimitsChange = typeof MemoryLimitsChange.Type

/**
 * Why a SearXNG instance address can't be used, if it can't: it must be an absolute http(s) URL with no
 * credentials, query or fragment, since the search path and query are added to it.
 */
export const webSearchUrlProblem = (value: string): string | undefined => {
  if (value.trim() !== value || value.length === 0) return "Enter the address of your SearXNG instance."
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return "Enter a full address, such as http://127.0.0.1:8888."
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "The address must start with http:// or https://."
  if (parsed.username !== "" || parsed.password !== "") return "The address must not contain a user name or password."
  if (parsed.search !== "" || parsed.hash !== "") return "The address must not contain a query (?) or fragment (#)."
  return undefined
}

export const WEB_SEARCH_MAX_RESULTS = 10
export const WEB_SEARCH_MAX_READ_PAGES = 5

/**
 * Which SearXNG category a search uses: news, limited to recent articles, when the message asks for
 * news or today's events (`auto`), always the general web, or always news.
 */
export const WebSearchCategory = Schema.Literal("auto", "general", "news")
export type WebSearchCategory = typeof WebSearchCategory.Type

/** How pages are rendered in a browser: never, when a plain read finds little text, or every time. */
export const WebSearchRenderMode = Schema.Literal("off", "fallback", "always")
export type WebSearchRenderMode = typeof WebSearchRenderMode.Type

/** A SearXNG search language: a language code such as `fr` or `fr-FR`, `all`, or `auto`. */
export const WebSearchLanguage = Schema.String.pipe(Schema.pattern(/^(all|auto|[a-z]{2,3}(-[A-Za-z]{2,4})?)$/))

/** The SearXNG instance Chat searches the web with, when a chat asks for it. */
export const WebSearchSettings = Schema.Struct({
  enabled: Schema.Boolean,
  url: Schema.String.pipe(
    Schema.maxLength(2_048),
    Schema.filter((value) => webSearchUrlProblem(value) ?? true),
  ),
  maxResults: Schema.Int.pipe(Schema.between(1, WEB_SEARCH_MAX_RESULTS)),
  // Settings saved before these existed take their defaults.
  category: Schema.optionalWith(WebSearchCategory, { default: () => "auto" as const }),
  language: Schema.optionalWith(WebSearchLanguage, { default: () => "fr" }),
  /** How many of the first results have their page read, so the model sees their text and not only a snippet. */
  readPages: Schema.optionalWith(Schema.Int.pipe(Schema.between(0, WEB_SEARCH_MAX_READ_PAGES)), { default: () => 3 }),
  /**
   * Whether pages behind a known consent wall (YouTube, Google) are read by sending that site's fixed
   * « reject optional cookies » consent cookie, and only to that site.
   */
  acceptConsent: Schema.optionalWith(Schema.Boolean, { default: () => true }),
  /** Whether pages are rendered in this machine's browser, for pages built by JavaScript: never, as a fallback, or always. */
  renderPages: Schema.optionalWith(WebSearchRenderMode, { default: () => "fallback" as const }),
  /** Seconds a page may take to render in the browser. */
  renderTimeoutSeconds: Schema.optionalWith(Schema.Int.pipe(Schema.between(5, 60)), { default: () => 15 }),
})
export type WebSearchSettings = typeof WebSearchSettings.Type

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  enabled: false,
  url: "http://127.0.0.1:8888",
  maxResults: 5,
  category: "auto",
  language: "fr",
  readPages: 3,
  acceptConsent: true,
  renderPages: "fallback",
  renderTimeoutSeconds: 15,
}

/** A test search answered: how many results the instance returned, and how many of their pages were read. */
export const WebSearchTestResult = Schema.Struct({
  results: Schema.NonNegativeInt,
  pagesRead: Schema.NonNegativeInt,
  /** The browser pages are rendered with, or null when this machine has none. */
  browser: Schema.NullOr(Schema.String),
})
export type WebSearchTestResult = typeof WebSearchTestResult.Type

export class ServerSettingsFailed extends Schema.TaggedError<ServerSettingsFailed>()("ServerSettingsFailed", {
  message: Schema.String,
}) {}
