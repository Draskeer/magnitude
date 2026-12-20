import { Data, Effect } from "effect"
import { lookup as dnsLookup, type LookupAddress } from "node:dns"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP } from "node:net"
import { channelId, channelName, channelVideos, embeddedJson, feedVideos, videoListText, watchPageText } from "./youtube-page"

// Reads the readable text of a public web page for Chat's web search. Only public http(s) servers are
// ever contacted: every address a host name resolves to is checked at connection time, so neither a
// private address in DNS nor a redirect to one reaches this machine's network. No cookie of the user's
// or any received cookie is ever sent, only the fixed consent cookies of `CONSENT_COOKIES` to their own
// hosts when allowed, and nothing about the page or its address is logged.

export const PAGE_TIMEOUT_MS = 5_000
export const MAX_PAGE_BYTES = 200 * 1024
/** YouTube pages embed their data after over a megabyte of markup. */
export const MAX_YOUTUBE_PAGE_BYTES = 3 * 1024 * 1024
export const MAX_PAGE_TEXT_CHARS = 1_500
const MAX_REDIRECTS = 3

const ipv4Parts = (address: string): ReadonlyArray<number> | undefined => {
  const parts = address.split(".").map(Number)
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : undefined
}

const publicIpv4 = (address: string): boolean => {
  const parts = ipv4Parts(address)
  if (parts === undefined) return false
  const [a, b, c] = parts as [number, number, number, number]
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  )
}

/** The 8 groups of an IPv6 address, an embedded IPv4 tail included, or none if it is not one. */
const ipv6Groups = (address: string): ReadonlyArray<number> | undefined => {
  let text = address.toLowerCase().replace(/%.*$/, "")
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (tail) {
    const parts = ipv4Parts(tail[1]!)
    if (parts === undefined) return undefined
    text = text.slice(0, -tail[1]!.length) + `${((parts[0]! << 8) | parts[1]!).toString(16)}:${((parts[2]! << 8) | parts[3]!).toString(16)}`
  }
  const halves = text.split("::")
  if (halves.length > 2) return undefined
  const parse = (half: string) => (half === "" ? [] : half.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN)))
  const head = parse(halves[0]!)
  const rest = halves.length === 2 ? parse(halves[1]!) : []
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - rest.length).fill(0), ...rest] : head
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0) ? groups : undefined
}

const embeddedIpv4 = (groups: ReadonlyArray<number>, from: number) =>
  `${groups[from]! >> 8}.${groups[from]! & 255}.${groups[from + 1]! >> 8}.${groups[from + 1]! & 255}`

const publicIpv6 = (address: string): boolean => {
  const g = ipv6Groups(address)
  if (g === undefined) return false
  if (g.every((group) => group === 0)) return false // ::
  if (g.slice(0, 7).every((group) => group === 0) && g[7] === 1) return false // ::1
  if (g.slice(0, 5).every((group) => group === 0) && (g[5] === 0xffff || g[5] === 0)) return publicIpv4(embeddedIpv4(g, 6)) // mapped / compatible
  if (g[0] === 0x64 && g[1] === 0xff9b) return publicIpv4(embeddedIpv4(g, 6)) // NAT64
  if (g[0] === 0x2002) return publicIpv4(embeddedIpv4(g, 1)) // 6to4
  if ((g[0]! & 0xfe00) === 0xfc00) return false // unique local
  if ((g[0]! & 0xffc0) === 0xfe80) return false // link-local
  if ((g[0]! & 0xff00) === 0xff00) return false // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false // discard
  return true
}

/** Whether an IP address is on the public internet: never loopback, private, link-local, multicast or reserved. */
export const isPublicAddress = (address: string): boolean => {
  switch (isIP(address)) {
    case 4:
      return publicIpv4(address)
    case 6:
      return publicIpv6(address)
    default:
      return false
  }
}

/** Why a page address may not be read, if it may not. */
export const pageUrlProblem = (url: URL): string | undefined => {
  if (url.protocol !== "http:" && url.protocol !== "https:") return "not http(s)"
  if (url.username !== "" || url.password !== "") return "credentials in the address"
  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (isIP(host) !== 0 && !isPublicAddress(host)) return "not a public address"
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return "not a public host"
  return undefined
}

class PageRefused extends Error {}

/** A page that could not be fetched at all, and why, in words for the model. */
class PageUnreachable extends Data.TaggedError("PageUnreachable")<{ readonly reason: string }> {}

/** Resolves a host name and refuses it unless every address it resolves to is public. */
export const publicLookup = (
  hostname: string,
  options: { readonly family?: number | string; readonly all?: boolean },
  callback: (error: NodeJS.ErrnoException | null, address: string | ReadonlyArray<LookupAddress>, family?: number) => void,
) => {
  dnsLookup(hostname, { all: true, family: options.family === 6 || options.family === "IPv6" ? 6 : options.family === 4 || options.family === "IPv4" ? 4 : 0 }, (error, addresses) => {
    if (error) return callback(error, [])
    if (addresses.length === 0 || !addresses.every((entry) => isPublicAddress(entry.address))) {
      return callback(Object.assign(new PageRefused("not a public address"), { code: "EREFUSED" }), [])
    }
    if (options.all) return callback(null, addresses)
    callback(null, addresses[0]!.address, addresses[0]!.family)
  })
}

const charsetOf = (contentType: string) => /charset\s*=\s*"?([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase() ?? "utf-8"

const decode = (bytes: Uint8Array, contentType: string) => {
  try {
    return new TextDecoder(charsetOf(contentType)).decode(bytes)
  } catch {
    return new TextDecoder("utf-8").decode(bytes)
  }
}

interface Fetched {
  readonly status: number
  readonly location: string | undefined
  readonly contentType: string
  readonly body: Uint8Array
}

/**
 * Consent cookies that let a page be read past a consent wall served instead of the page. Each is
 * sent only to the hosts of its own domains, never to any other host, a redirect's included, and
 * records the choice that declines optional cookies wherever the site offers it.
 *
 * - `SOCS=CAI` on YouTube and Google: the « Reject all » choice of consent.youtube.com and
 *   consent.google.com, which otherwise answer every request from the EU with a redirect to their
 *   consent page. Checked against www.youtube.com, www.google.com and www.google.fr.
 *
 * Most other sites show their consent banner over a page whose content is already in the HTML, so
 * they need nothing; sites that refuse automated readers altogether (HTTP 403) stay unread.
 */
export const CONSENT_COOKIES: ReadonlyArray<{ readonly domains: ReadonlyArray<string>; readonly cookie: string }> = [
  { domains: ["youtube.com", "google.com", "google.fr"], cookie: "SOCS=CAI" },
]

/** The consent cookie for a host, if one of `CONSENT_COOKIES` covers it: its domain or a subdomain of it. */
export const consentCookieFor = (hostname: string): string | undefined => {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  return CONSENT_COOKIES.find(({ domains }) => domains.some((domain) => host === domain || host.endsWith(`.${domain}`)))?.cookie
}

const isYouTube = (hostname: string) => /(^|\.)youtube\.com\.?$/i.test(hostname)

/** How much of a page is read: YouTube pages carry their data at the end of a page of over a megabyte. */
const maxBytesFor = (url: URL) => (isYouTube(url.hostname) ? MAX_YOUTUBE_PAGE_BYTES : MAX_PAGE_BYTES)

/** A current desktop browser's, so sites serve their ordinary page. */
const BROWSER_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

export interface ReadOptions {
  readonly language: string
  /** Whether `CONSENT_COOKIES` are sent to the hosts they cover. */
  readonly acceptConsent: boolean
  /** How much readable text is kept. */
  readonly maxChars?: number
}

/** One GET to a public address, reading at most the host's byte limit of a text body. */
const getOnce = (url: URL, options: ReadOptions, signal: AbortSignal): Promise<Fetched> =>
  new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest
    const maxBytes = maxBytesFor(url)
    // No cookie of the user's is ever sent, nor one this or any earlier response set: only a consent
    // cookie computed for this very host.
    const cookie = options.acceptConsent ? consentCookieFor(url.hostname) : undefined
    const req = send(url, {
      method: "GET",
      agent: false,
      lookup: publicLookup as never,
      signal,
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.1",
        "Accept-Language": options.language === "all" || options.language === "auto" ? "*" : `${options.language},*;q=0.5`,
        ...(cookie === undefined ? {} : { Cookie: cookie }),
      },
    }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0
      const contentType = String(res.headers["content-type"] ?? "")
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined
      if (status < 200 || status >= 300 || !/text\/html|application\/xhtml\+xml|text\/plain|text\/xml|application\/(?:atom\+|rss\+)?xml/i.test(contentType)) {
        res.destroy()
        return resolve({ status, location, contentType, body: new Uint8Array() })
      }
      const chunks: Array<Buffer> = []
      let size = 0
      res.on("data", (chunk: Buffer) => {
        const room = maxBytes - size
        chunks.push(room < chunk.length ? chunk.subarray(0, room) : chunk)
        size += Math.min(room, chunk.length)
        if (size >= maxBytes) {
          res.destroy()
          resolve({ status, location, contentType, body: Buffer.concat(chunks) })
        }
      })
      res.on("end", () => resolve({ status, location, contentType, body: Buffer.concat(chunks) }))
      res.on("error", reject)
      res.on("close", () => resolve({ status, location, contentType, body: Buffer.concat(chunks) }))
    })
    req.on("error", reject)
    req.end()
  })

const named: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", laquo: "«", raquo: "»", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", eacute: "é", egrave: "è",
  ecirc: "ê", agrave: "à", acirc: "â", ccedil: "ç", ocirc: "ô", ucirc: "û", ugrave: "ù", icirc: "î", euro: "€",
}

const decodeEntities = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " "
    }
    return named[body.toLowerCase()] ?? entity
  })

/**
 * The readable text of an HTML page: its article or main content when it marks one, without scripts,
 * styles, navigation, headers, footers or forms, keeping only lines long enough to be prose.
 */
export const htmlToText = (html: string, max = MAX_PAGE_TEXT_CHARS): string => {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe|template|button|select)\b[\s\S]*?<\/\1\s*>/gi, " ")
  const region = /<article\b[\s\S]*?<\/article\s*>/i.exec(text)?.[0] ?? /<main\b[\s\S]*?<\/main\s*>/i.exec(text)?.[0]
    ?? /<body\b[\s\S]*<\/body\s*>/i.exec(text)?.[0]
  if (region !== undefined) text = region
  text = text
    .replace(/<(br|p|div|li|h[1-6]|tr|section|article|blockquote|pre|dd|dt)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|blockquote|pre)\s*>/gi, "\n")
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, " ")
  const lines = decodeEntities(text)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 40 || (line.length >= 20 && /[.!?:]$/.test(line)))
    // Script left in the markup (templating, inline handlers) is not prose.
    .filter((line) => (line.match(/[{}();=$<>]/g)?.length ?? 0) <= line.length * 0.03)
    .filter((line) => !/\burl\(|@font-face|@media|function\s*\(|=>/.test(line))
  const joined = lines.join("\n")
  return joined.length <= max ? joined : `${joined.slice(0, max - 1).trimEnd()}…`
}

/** A page as read: its readable text, or why it could not be read, in words for the model. */
export type PageRead =
  | { readonly _tag: "Read"; readonly text: string }
  | { readonly _tag: "Unread"; readonly reason: string }

const unread = (reason: string): PageRead => ({ _tag: "Unread", reason })

/** A response that ends the redirects: the address it came from and what it sent. */
type Landed = { readonly url: URL; readonly fetched: Fetched }

/** Follows up to `MAX_REDIRECTS` redirects, checking every address before it is contacted. */
const follow = async (start: URL, options: ReadOptions, signal: AbortSignal): Promise<Landed | PageRead> => {
  let url = start
  for (let redirects = 0; ; redirects += 1) {
    if (pageUrlProblem(url) !== undefined) {
      return unread(redirects === 0 ? "its address is not a public web address" : "it redirected to an address that is not a public web address")
    }
    const fetched = await getOnce(url, options, signal)
    if (fetched.status >= 300 && fetched.status < 400 && fetched.location !== undefined) {
      if (redirects >= MAX_REDIRECTS) return unread("it redirected too many times")
      url = new URL(fetched.location, url)
      continue
    }
    return { url, fetched }
  }
}

const YOUTUBE_CHANNEL = /^\/(?:@[^/]+|channel\/UC[\w-]{22}|c\/[^/]+|user\/[^/]+)(?:\/(?:videos|featured|streams|shorts))?\/?$/

/** A YouTube channel's videos: from the page's embedded data, else from the channel's RSS feed. */
const youtubeChannel = async (html: string, options: ReadOptions, max: number, signal: AbortSignal): Promise<PageRead> => {
  const data = embeddedJson(html, "ytInitialData")
  const name = channelName(data)
  const heading = `YouTube channel${name === undefined ? "" : ` « ${name} »`}: its videos, newest first`
  const videos = channelVideos(data)
  if (videos.length > 0) return { _tag: "Read", text: videoListText(heading, videos, max) }
  const id = channelId(html)
  if (id === undefined) return unread("YouTube did not include the channel's videos in its page")
  const feed = await follow(new URL(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`), options, signal)
  if (!("fetched" in feed)) return feed
  const listed = feedVideos(decode(feed.fetched.body, feed.fetched.contentType))
  return listed.length > 0
    ? { _tag: "Read", text: videoListText(heading, listed, max) }
    : unread("neither the channel page nor its RSS feed listed videos")
}

/**
 * The readable text of a public page, or why it can't be read: a refused or unreachable address, too
 * many redirects, a consent or bot wall, a page that isn't text, or one that takes longer than the
 * timeout. YouTube channel and video pages are read from the data they embed.
 */
const readPlain = (
  address: string,
  options: ReadOptions & { readonly timeoutMs?: number },
): Effect.Effect<PageRead> => {
  const max = options.maxChars ?? MAX_PAGE_TEXT_CHARS
  const timeoutMs = options.timeoutMs ?? PAGE_TIMEOUT_MS
  return Effect.tryPromise({
    try: async (signal): Promise<PageRead> => {
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.addEventListener("abort", abort)
      const timer = setTimeout(abort, timeoutMs)
      try {
        let start: URL
        try {
          start = new URL(address)
        } catch {
          return unread("its address is not a valid web address")
        }
        const landed = await follow(start, options, controller.signal)
        if (!("fetched" in landed)) return landed
        const { url, fetched } = landed
        if (/^consent\./i.test(url.hostname)) return unread("the site answered with its cookie consent page instead of the page")
        if (fetched.status === 401 || fetched.status === 403 || fetched.status === 429) {
          return unread(`the site refused automated reading (HTTP ${fetched.status})`)
        }
        if (fetched.status < 200 || fetched.status >= 300) return unread(`the site answered with HTTP ${fetched.status}`)
        if (fetched.body.length === 0) return unread("the page is not a text or web page")
        const raw = decode(fetched.body, fetched.contentType)
        if (isYouTube(url.hostname)) {
          if (YOUTUBE_CHANNEL.test(url.pathname)) return await youtubeChannel(raw, options, max, controller.signal)
          if (url.pathname === "/watch") {
            const video = watchPageText(embeddedJson(raw, "ytInitialPlayerResponse"), max)
            return video === undefined ? unread("YouTube did not include the video's details in its page") : { _tag: "Read", text: video }
          }
        }
        const text = /text\/plain/i.test(fetched.contentType)
          ? raw.replace(/\s+/g, " ").trim().slice(0, max)
          : htmlToText(raw, max)
        return text.length > 0
          ? { _tag: "Read", text }
          : unread("the page has no readable text in its HTML (it may be built by JavaScript in the browser)")
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
      }
    },
    catch: (error) => new PageUnreachable({
      reason: error instanceof PageRefused || (error instanceof Error && "code" in error && error.code === "EREFUSED")
        ? "its host name leads to an address that is not public"
        : error instanceof Error && error.name === "AbortError"
          ? `it did not answer within ${Math.round(timeoutMs / 1000)} seconds`
          : "the site could not be reached",
    }),
  }).pipe(Effect.catchAll((failure) => Effect.succeed(unread(failure.reason))))
}

/** How pages are rendered in a browser: never, when a plain read finds little text, or every time. */
export type RenderMode = "off" | "fallback" | "always"

/** Less readable text than this means the page is mostly built in the browser. */
export const SPARSE_TEXT_CHARS = 200

/**
 * Whether a plain read should be followed by a render in the browser: in fallback mode, when it found
 * little or no text. A page that refused automated reading, or one that isn't reachable or public, is
 * not retried in a browser.
 */
export const shouldRender = (mode: RenderMode, read: PageRead): boolean => {
  if (mode === "off") return false
  if (read._tag === "Read") return read.text.length < SPARSE_TEXT_CHARS
  return read.reason.startsWith("the page has no readable text")
}

/** The better of a plain read and a render of the same page: the one that read more. */
export const betterRead = (plain: PageRead, rendered: PageRead): PageRead => {
  if (rendered._tag === "Read") return plain._tag === "Read" && plain.text.length >= rendered.text.length ? plain : rendered
  // A render that failed says why when the plain read found little or nothing; else the plain text stays.
  return plain._tag === "Read" && plain.text.length >= SPARSE_TEXT_CHARS ? plain : rendered
}

/**
 * A page as the model reads it: read plainly, and rendered in a browser too when `render` asks for it
 * (always, or as a fallback when the plain read found little text). YouTube is always read from the
 * data its pages embed.
 */
export const readPage = (
  address: string,
  options: ReadOptions & {
    readonly timeoutMs?: number
    readonly render?: { readonly mode: RenderMode; readonly page: (address: string) => Effect.Effect<PageRead> }
  },
): Effect.Effect<PageRead> => {
  const plain = readPlain(address, options)
  const render = options.render
  let youtube = false
  try {
    youtube = isYouTube(new URL(address).hostname)
  } catch {
    // An invalid address is said so by the plain read.
  }
  if (render === undefined || render.mode === "off" || youtube) return plain
  if (render.mode === "always") {
    return Effect.flatMap(render.page(address), (rendered) =>
      rendered._tag === "Read" ? Effect.succeed(rendered) : Effect.map(plain, (read) => betterRead(read, rendered)))
  }
  return Effect.flatMap(plain, (read) =>
    shouldRender(render.mode, read) ? Effect.map(render.page(address), (rendered) => betterRead(read, rendered)) : Effect.succeed(read))
}
