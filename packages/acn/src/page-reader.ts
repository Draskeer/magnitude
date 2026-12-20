import { Effect, Option } from "effect"
import { lookup as dnsLookup, type LookupAddress } from "node:dns"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP } from "node:net"

// Reads the readable text of a public web page for Chat's web search. Only public http(s) servers are
// ever contacted: every address a host name resolves to is checked at connection time, so neither a
// private address in DNS nor a redirect to one reaches this machine's network. No cookies or
// credentials are sent, and nothing about the page or its address is logged.

export const PAGE_TIMEOUT_MS = 5_000
export const MAX_PAGE_BYTES = 200 * 1024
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

/** Resolves a host name and refuses it unless every address it resolves to is public. */
const publicLookup = (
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

/** One GET to a public address, reading at most `MAX_PAGE_BYTES` of a text body. */
const getOnce = (url: URL, language: string, signal: AbortSignal): Promise<Fetched> =>
  new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest
    const req = send(url, {
      method: "GET",
      agent: false,
      lookup: publicLookup as never,
      signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; MagnitudeChat/1.0; +https://magnitude.dev)",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
        "Accept-Language": language === "all" || language === "auto" ? "*" : `${language},*;q=0.5`,
      },
    }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0
      const contentType = String(res.headers["content-type"] ?? "")
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined
      if (status < 200 || status >= 300 || !/text\/html|application\/xhtml\+xml|text\/plain/i.test(contentType)) {
        res.destroy()
        return resolve({ status, location, contentType, body: new Uint8Array() })
      }
      const chunks: Array<Buffer> = []
      let size = 0
      res.on("data", (chunk: Buffer) => {
        const room = MAX_PAGE_BYTES - size
        chunks.push(room < chunk.length ? chunk.subarray(0, room) : chunk)
        size += Math.min(room, chunk.length)
        if (size >= MAX_PAGE_BYTES) {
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
  const joined = lines.join("\n")
  return joined.length <= max ? joined : `${joined.slice(0, max - 1).trimEnd()}…`
}

/**
 * The readable text of a public page, or none when it can't be read: a refused or unreachable address,
 * too many redirects, a page that isn't text, or one that takes longer than `PAGE_TIMEOUT_MS`.
 */
export const readPage = (address: string, language: string): Effect.Effect<Option.Option<string>> =>
  Effect.tryPromise({
    try: async (signal) => {
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.addEventListener("abort", abort)
      const timer = setTimeout(abort, PAGE_TIMEOUT_MS)
      try {
        let url = new URL(address)
        for (let redirects = 0; ; redirects += 1) {
          if (pageUrlProblem(url) !== undefined) return Option.none<string>()
          const fetched = await getOnce(url, language, controller.signal)
          if (fetched.status >= 300 && fetched.status < 400 && fetched.location !== undefined) {
            if (redirects >= MAX_REDIRECTS) return Option.none<string>()
            url = new URL(fetched.location, url)
            continue
          }
          if (fetched.status < 200 || fetched.status >= 300 || fetched.body.length === 0) return Option.none<string>()
          const raw = decode(fetched.body, fetched.contentType)
          const text = /text\/plain/i.test(fetched.contentType)
            ? raw.replace(/\s+/g, " ").trim().slice(0, MAX_PAGE_TEXT_CHARS)
            : htmlToText(raw)
          return text.length > 0 ? Option.some(text) : Option.none<string>()
        }
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
      }
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => Option.none<string>()))
