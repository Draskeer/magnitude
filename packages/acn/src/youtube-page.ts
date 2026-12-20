// What a YouTube page holds, read from the data the page embeds rather than from its markup, which
// YouTube renders in the browser: a channel's videos, or a video's details. Pure functions over text.

/** The JSON object assigned to `name` in a page's inline script, if the page has it. */
export const embeddedJson = (html: string, name: string): unknown => {
  const marker = new RegExp(`(?:var\\s+|window\\[["'])${name}(?:["']\\])?\\s*=\\s*`).exec(html)
  if (marker === null) return undefined
  const start = marker.index + marker[0].length
  if (html[start] !== "{") return undefined
  // The object ends at its matching brace, strings and their escapes skipped.
  let depth = 0
  let inString = false
  for (let index = start; index < html.length; index += 1) {
    const char = html[index]
    if (inString) {
      if (char === "\\") index += 1
      else if (char === "\"") inString = false
    } else if (char === "\"") inString = true
    else if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, index + 1))
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

type Json = { readonly [key: string]: unknown }
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => {
  if (typeof value === "string") return value
  if (!isObject(value)) return undefined
  if (typeof value.content === "string") return value.content
  if (typeof value.simpleText === "string") return value.simpleText
  if (Array.isArray(value.runs)) return value.runs.map((run) => (isObject(run) && typeof run.text === "string" ? run.text : "")).join("")
  return undefined
}

/** Every value under `key` anywhere in a JSON tree, in document order. */
const collect = (node: unknown, key: string, found: Array<unknown> = []): Array<unknown> => {
  if (Array.isArray(node)) for (const item of node) collect(item, key, found)
  else if (isObject(node)) {
    for (const [name, value] of Object.entries(node)) {
      if (name === key) found.push(value)
      collect(value, key, found)
    }
  }
  return found
}

export interface YouTubeVideo {
  readonly id: string
  readonly title: string
  /** What YouTube shows under it, such as views and age (« 156 k · il y a 9 h »). */
  readonly details: string
  readonly duration: string | undefined
}

/** A channel page's videos, in the order the page lists them: its newer lockup layout or the older renderers. */
export const channelVideos = (initialData: unknown): ReadonlyArray<YouTubeVideo> => {
  const videos: Array<YouTubeVideo> = []
  const seen = new Set<string>()
  const add = (video: YouTubeVideo) => {
    if (!/^[\w-]{11}$/.test(video.id) || seen.has(video.id) || video.title.length === 0) return
    seen.add(video.id)
    videos.push(video)
  }
  for (const lockup of collect(initialData, "lockupViewModel")) {
    if (!isObject(lockup) || typeof lockup.contentId !== "string") continue
    const metadata = isObject(lockup.metadata) && isObject(lockup.metadata.lockupMetadataViewModel) ? lockup.metadata.lockupMetadataViewModel : {}
    const parts = collect(metadata.metadata, "metadataParts").flatMap((row) => (Array.isArray(row) ? row : []))
      .map((part) => (isObject(part) ? text(part.text) : undefined))
      .filter((part): part is string => part !== undefined && part.length > 0)
    const badge = collect(lockup.contentImage, "thumbnailBadgeViewModel")
      .map((value) => (isObject(value) ? text(value.text) : undefined))
      .find((value): value is string => value !== undefined && /^\d+(:\d{2}){1,2}$/.test(value))
    add({ id: lockup.contentId, title: text(metadata.title) ?? "", details: parts.join(" · "), duration: badge })
  }
  for (const renderer of [...collect(initialData, "videoRenderer"), ...collect(initialData, "gridVideoRenderer")]) {
    if (!isObject(renderer) || typeof renderer.videoId !== "string") continue
    const details = [text(renderer.viewCountText) ?? text(renderer.shortViewCountText), text(renderer.publishedTimeText)]
      .filter((part): part is string => part !== undefined && part.length > 0)
    add({ id: renderer.videoId, title: text(renderer.title) ?? "", details: details.join(" · "), duration: text(renderer.lengthText) })
  }
  return videos
}

/** A channel's ID (`UC…`), from its page's metadata or links. */
export const channelId = (html: string): string | undefined =>
  /"externalId":"(UC[\w-]{22})"/.exec(html)?.[1] ?? /channel_id=(UC[\w-]{22})/.exec(html)?.[1] ?? /"browseId":"(UC[\w-]{22})"/.exec(html)?.[1]

/** A channel's name, from its page's metadata. */
export const channelName = (initialData: unknown): string | undefined => {
  const metadata = collect(initialData, "channelMetadataRenderer")[0]
  return isObject(metadata) && typeof metadata.title === "string" ? metadata.title : undefined
}

const xmlText = (value: string) =>
  value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").trim()

/** A channel's videos from its RSS feed (`/feeds/videos.xml?channel_id=…`): the latest 15, with their publication dates. */
export const feedVideos = (xml: string): ReadonlyArray<YouTubeVideo> =>
  [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].flatMap(([, entry]) => {
    const id = /<yt:videoId>([\w-]{11})<\/yt:videoId>/.exec(entry!)?.[1]
    const title = /<title>([\s\S]*?)<\/title>/.exec(entry!)?.[1]
    const published = /<published>([^<]+)<\/published>/.exec(entry!)?.[1]
    return id === undefined || title === undefined
      ? []
      : [{ id, title: xmlText(title), details: published === undefined ? "" : `published ${published.slice(0, 10)}`, duration: undefined }]
  })

/** A list of videos as the model reads it: one line each, with its watch address. */
export const videoListText = (heading: string, videos: ReadonlyArray<YouTubeVideo>, max: number): string => {
  const lines = [heading]
  for (const [index, video] of videos.entries()) {
    const line = `${index + 1}. ${video.title}${video.duration === undefined ? "" : ` (${video.duration})`}${video.details.length > 0 ? ` — ${video.details}` : ""} — https://www.youtube.com/watch?v=${video.id}`
    if (lines.join("\n").length + line.length + 1 > max) break
    lines.push(line)
  }
  return lines.join("\n")
}

/** A watch page's video: its title, channel, length, views and description. */
export const watchPageText = (playerResponse: unknown, max: number): string | undefined => {
  const details = isObject(playerResponse) && isObject(playerResponse.videoDetails) ? playerResponse.videoDetails : undefined
  if (details === undefined || typeof details.title !== "string") return undefined
  const seconds = Number(details.lengthSeconds)
  const length = Number.isFinite(seconds) && seconds > 0
    ? `${Math.floor(seconds / 3600) > 0 ? `${Math.floor(seconds / 3600)}:` : ""}${String(Math.floor((seconds % 3600) / 60)).padStart(Math.floor(seconds / 3600) > 0 ? 2 : 1, "0")}:${String(seconds % 60).padStart(2, "0")}`
    : undefined
  const lines = [
    `YouTube video: ${details.title}`,
    ...(typeof details.author === "string" ? [`Channel: ${details.author}`] : []),
    ...(length === undefined ? [] : [`Length: ${length}`]),
    ...(typeof details.viewCount === "string" ? [`Views: ${Number(details.viewCount).toLocaleString("en-US")}`] : []),
    ...(typeof details.shortDescription === "string" && details.shortDescription.trim().length > 0 ? [`Description:\n${details.shortDescription.trim()}`] : []),
  ]
  const joined = lines.join("\n")
  return joined.length <= max ? joined : `${joined.slice(0, max - 1).trimEnd()}…`
}
