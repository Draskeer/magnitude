import { Data, Effect } from "effect"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { connect, isIP, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CONSENT_COOKIES, htmlToText, isPublicAddress, pageUrlProblem, type PageRead, publicLookup } from "./page-reader"

// Renders a page in a headless browser already installed on this machine (Chrome, Edge or Chromium),
// for pages whose text is built by JavaScript. Nothing is downloaded: with no browser found, rendering
// is unavailable and pages are read as before.
//
// Every render runs in a browser of its own, started for it with a new empty profile in a temporary
// folder that is deleted afterwards, so no profile, cookie or storage of the user's or of an earlier
// page is ever seen. Its traffic is held to the same rules as a plain page read:
// - all of it goes through a proxy run here, which connects only to public addresses, checked after
//   DNS resolution at connection time, so no request, redirect, subresource or WebSocket reaches this
//   machine or its network;
// - each request is also checked before it is sent: only http(s), data and blob addresses, no private
//   address, and no images, media or fonts, which the text doesn't need;
// - downloads, popups, permission prompts and dialogs are refused.
// Nothing hides that the browser is automated, and nothing is retried past a refusal or a CAPTCHA.
// The browser is closed, its process tree ended and its folder deleted however the render ends.
// Nothing about the page or its address is logged.


export const MAX_RENDER_REQUESTS = 400
const MAX_CONCURRENT_RENDERS = 2
const MAX_RENDER_HTML_CHARS = 3_000_000
const MAX_PAGE_LINKS = 25

/** A browser this machine already has. */
export interface SystemBrowser {
  readonly name: string
  readonly path: string
}

const browserCandidates = (): ReadonlyArray<SystemBrowser> => {
  const env = process.env
  const override = env.MAGNITUDE_BROWSER_PATH?.trim()
  const fromOverride = override ? [{ name: "Configured browser", path: override }] : []
  switch (process.platform) {
    case "win32": {
      const roots = [env["ProgramFiles"], env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter((root): root is string => !!root)
      return [
        ...fromOverride,
        ...roots.map((root) => ({ name: "Google Chrome", path: join(root, "Google", "Chrome", "Application", "chrome.exe") })),
        ...roots.map((root) => ({ name: "Microsoft Edge", path: join(root, "Microsoft", "Edge", "Application", "msedge.exe") })),
        ...roots.map((root) => ({ name: "Chromium", path: join(root, "Chromium", "Application", "chrome.exe") })),
      ]
    }
    case "darwin":
      return [
        ...fromOverride,
        { name: "Google Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
        { name: "Microsoft Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
        { name: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
      ]
    default:
      return [
        ...fromOverride,
        ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"]
          .flatMap((name) => ["/usr/bin", "/usr/local/bin", "/snap/bin"].map((dir) => ({ name, path: join(dir, name) }))),
      ]
  }
}

let found: SystemBrowser | null | undefined
/** The first installed browser that can render pages, if this machine has one. */
export const systemBrowser = (): SystemBrowser | undefined => {
  if (found === undefined) found = browserCandidates().find((candidate) => existsSync(candidate.path)) ?? null
  return found ?? undefined
}

const BLOCKED_RESOURCES = new Set(["Image", "Media", "Font"])

/** Whether the browser may send a request: http(s) to a host that isn't private, or inline data; no images, media or fonts. */
export const requestAllowed = (url: string, resourceType: string | undefined, count: number): boolean => {
  if (count > MAX_RENDER_REQUESTS) return false
  if (resourceType !== undefined && BLOCKED_RESOURCES.has(resourceType)) return false
  if (url.startsWith("data:") || url.startsWith("blob:")) return true
  try {
    return pageUrlProblem(new URL(url)) === undefined
  } catch {
    return false
  }
}

/** Whether a proxy may connect to a host: a name it will resolve and check, or a public address. */
export const proxyTargetAllowed = (host: string): boolean => {
  const bare = host.replace(/^\[|\]$/g, "")
  if (bare.length === 0) return false
  if (isIP(bare) !== 0) return isPublicAddress(bare)
  return !(bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local") || bare.endsWith(".internal"))
}

/** A proxy on this machine's loopback that connects the browser only to public addresses. */
const startGuardProxy = (): Promise<{ readonly port: number; readonly close: () => void; readonly refused: Set<string> }> =>
  new Promise((resolve, reject) => {
    const refused = new Set<string>()
    const sockets = new Set<Socket>()
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      // A plain http request, sent to the proxy with its absolute address.
      let target: URL
      try {
        target = new URL(req.url ?? "")
      } catch {
        res.writeHead(400).end()
        return
      }
      if (target.protocol !== "http:" || !proxyTargetAllowed(target.hostname)) {
        refused.add(target.hostname)
        res.writeHead(403).end()
        return
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.toLowerCase().startsWith("proxy-")))
      const upstream = httpRequest(target, { method: req.method, headers, agent: false, lookup: publicLookup as never }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(res)
      })
      upstream.on("error", (error) => {
        if ((error as NodeJS.ErrnoException).code === "EREFUSED") refused.add(target.hostname)
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
      req.pipe(upstream)
    })
    server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      // An https or WebSocket tunnel: `host:port`.
      const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? "")
      const host = match?.[1]?.replace(/^\[|\]$/g, "")
      const port = Number(match?.[2])
      sockets.add(client)
      client.on("close", () => sockets.delete(client))
      client.on("error", () => client.destroy())
      if (host === undefined || !Number.isInteger(port) || port < 1 || port > 65_535 || !proxyTargetAllowed(host)) {
        if (host !== undefined) refused.add(host)
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n")
        return
      }
      const upstream = connect({ host, port, lookup: publicLookup as never })
      sockets.add(upstream)
      upstream.on("close", () => sockets.delete(upstream))
      upstream.on("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length > 0) upstream.write(head)
        upstream.pipe(client)
        client.pipe(upstream)
      })
      upstream.on("error", (error) => {
        if ((error as NodeJS.ErrnoException).code === "EREFUSED") refused.add(host)
        if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
        upstream.destroy()
      })
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address === null || typeof address === "string") return reject(new Error("proxy address"))
      resolve({
        port: address.port,
        refused,
        close: () => {
          for (const socket of sockets) socket.destroy()
          server.close()
        },
      })
    })
  })

type CdpMessage = { id?: number; method?: string; params?: any; result?: any; error?: { message: string }; sessionId?: string }

/** A minimal Chrome DevTools Protocol client over the browser's WebSocket. */
class Cdp {
  private next = 1
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  private readonly listeners = new Set<(message: CdpMessage) => void>()
  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as CdpMessage
      if (message.id !== undefined) {
        const waiting = this.pending.get(message.id)
        if (waiting === undefined) return
        this.pending.delete(message.id)
        if (message.error) waiting.reject(new Error(message.error.message))
        else waiting.resolve(message.result ?? {})
      } else for (const listener of this.listeners) listener(message)
    })
    socket.addEventListener("close", () => {
      for (const waiting of this.pending.values()) waiting.reject(new Error("browser closed"))
      this.pending.clear()
    })
  }

  static open = (url: string): Promise<Cdp> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      socket.addEventListener("open", () => resolve(new Cdp(socket)), { once: true })
      socket.addEventListener("error", () => reject(new Error("browser connection failed")), { once: true })
    })

  send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
    new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) return reject(new Error("browser closed"))
      const id = this.next++
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
    })

  on = (listener: (message: CdpMessage) => void) => {
    this.listeners.add(listener)
  }

  close = () => {
    try {
      this.socket.close()
    } catch {
      // Already closed.
    }
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Ends a browser process and every process it started. */
const endProcessTree = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.pid === undefined) return
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      killer.once("exit", () => resolve())
      killer.once("error", () => resolve())
    })
  } else {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      child.kill("SIGKILL")
    }
  }
  await Promise.race([exited, sleep(5_000)])
}

/** Deletes a folder, retrying while the ended browser still holds its files. */
const removeFolder = async (folder: string) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(folder, { recursive: true, force: true })
      return
    } catch {
      await sleep(200)
    }
  }
}

const browserArguments = (folder: string, proxyPort: number) => [
  "--headless=new",
  "--remote-debugging-port=0",
  `--user-data-dir=${folder}`,
  `--proxy-server=http://127.0.0.1:${proxyPort}`,
  // Loopback goes through the proxy too, which refuses it.
  "--proxy-bypass-list=<-loopback>",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-sync",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-client-side-phishing-detection",
  "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication",
  "--blink-settings=imagesEnabled=false",
  "--mute-audio",
  "--no-pings",
  "about:blank",
]

const LINKS_SCRIPT = `(() => {
  const out = []; const seen = new Set();
  const root = document.querySelector("main") || document.body;
  if (root) for (const a of root.querySelectorAll("a[href]")) {
    if (a.closest("nav,header,footer,aside,form")) continue;
    const text = (a.innerText || a.textContent || "").replace(/\\s+/g, " ").trim();
    if (text.length < 15 || text.length > 300) continue;
    const href = a.href;
    if (!/^https?:/i.test(href) || seen.has(href)) continue;
    seen.add(href); out.push({ text, href });
    if (out.length >= ${MAX_PAGE_LINKS}) break;
  }
  const html = document.documentElement ? document.documentElement.outerHTML.slice(0, ${MAX_RENDER_HTML_CHARS}) : "";
  const body = document.body ? document.body.innerText.slice(0, 200000) : "";
  return { html, body, title: document.title || "", links: out };
})()`

const ANTI_BOT = /captcha-delivery\.com|g-recaptcha|hcaptcha|cf-chl|challenge-platform|cf_chl_opt|Just a moment\.\.\.|px-captcha|Access to this page has been denied/i

/** The text a rendered page gives the model: its prose, then its main links with their addresses. */
export const renderedText = (
  page: { readonly html: string; readonly body: string; readonly links: ReadonlyArray<{ readonly text: string; readonly href: string }> },
  max: number,
): string => {
  const prose = htmlToText(page.html, Math.floor(max * 0.6)) || page.body.replace(/\s+/g, " ").trim().slice(0, Math.floor(max * 0.6))
  const lines = page.links.map((link) => `- ${link.text.slice(0, 160)} — ${link.href}`)
  let links = ""
  for (const line of lines) {
    if (prose.length + links.length + line.length + 20 > max) break
    links += `\n${line}`
  }
  return links.length === 0 ? prose : `${prose}${prose.length > 0 ? "\n\n" : ""}Links on the page:${links}`
}

const renders = Effect.runSync(Effect.makeSemaphore(MAX_CONCURRENT_RENDERS))

interface Session {
  ended: boolean
  starting?: Promise<Cdp>
  child?: ChildProcess
  folder?: string
  proxy?: { readonly port: number; readonly close: () => void; readonly refused: Set<string> }
  cdp?: Cdp
}

/** Starts the browser for one render. A render that ends meanwhile stops it starting any further. */
const startSession = async (browser: SystemBrowser, session: Session, deadline: number): Promise<Cdp> => {
  const stopIfEnded = () => {
    if (session.ended || Date.now() > deadline) throw new Error("render ended")
  }
  session.folder = await mkdtemp(join(tmpdir(), "magnitude-render-"))
  stopIfEnded()
  session.proxy = await startGuardProxy()
  stopIfEnded()
  const child = spawn(browser.path, browserArguments(session.folder, session.proxy.port), {
    stdio: "ignore",
    windowsHide: true,
    detached: process.platform !== "win32",
  })
  session.child = child
  child.once("error", () => undefined)
  const portFile = join(session.folder, "DevToolsActivePort")
  for (;;) {
    stopIfEnded()
    if (child.exitCode !== null) throw new Error("the browser stopped")
    const written = await readFile(portFile, "utf8").catch(() => "")
    const [port, path] = written.split(/\r?\n/)
    if (port && path) {
      session.cdp = await Cdp.open(`ws://127.0.0.1:${port}${path}`)
      stopIfEnded()
      return session.cdp
    }
    await sleep(50)
  }
}

/** Closes the browser, ends its process tree, stops the proxy and deletes the profile folder: always, once. */
const endSession = async (session: Session) => {
  session.ended = true
  await session.starting?.catch(() => undefined)
  await session.cdp?.send("Browser.close").catch(() => undefined)
  session.cdp?.close()
  const child = session.child
  if (child) {
    await Promise.race([new Promise<void>((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", () => resolve()))), sleep(1_500)])
    await endProcessTree(child)
  }
  session.proxy?.close()
  if (session.folder) await removeFolder(session.folder)
}

export interface RenderOptions {
  readonly maxChars: number
  readonly timeoutMs: number
  /** Whether the fixed consent cookies of `CONSENT_COOKIES` are set for their own sites. */
  readonly acceptConsent: boolean
}

/**
 * Why a page the browser ended on is not the page asked for, if it isn't: a consent page, or one a site
 * sends automated browsers to instead (Bien'ici's `/jail`, challenge or CAPTCHA pages).
 */
export const landedBlocked = (landed: string): string | undefined => {
  let url: URL
  try {
    url = new URL(landed)
  } catch {
    return undefined
  }
  if (/^consent\./i.test(url.hostname)) return "the site answered with its cookie consent page instead of the page"
  if (/\/(?:jail|blocked|captcha|challenge|cdn-cgi\/challenge-platform)(?:[/?#]|$)/i.test(url.pathname)) {
    return "the site sent the browser to its anti-bot page instead of the page"
  }
  return undefined
}

const PERMISSIONS = ["geolocation", "notifications", "videoCapture", "audioCapture", "midi", "clipboardReadWrite", "displayCapture", "sensors"]

const renderWith = async (cdp: Cdp, session: Session, address: string, options: RenderOptions, deadline: number): Promise<PageRead> => {
  const max = options.maxChars
  const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true })
  await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId }).catch(() => undefined)
  for (const name of PERMISSIONS) {
    await cdp.send("Browser.setPermission", { permission: { name }, setting: "denied", browserContextId }).catch(() => undefined)
  }
  if (options.acceptConsent) {
    // The same fixed consent cookies a plain read sends, scoped by the browser to their own domains.
    const cookies = CONSENT_COOKIES.flatMap(({ domains, cookie }) => {
      const [name, value] = cookie.split("=") as [string, string]
      return domains.map((domain) => ({ name, value, domain: `.${domain}`, path: "/", secure: true }))
    })
    await cdp.send("Storage.setCookies", { cookies, browserContextId }).catch(() => undefined)
  }
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId })
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
  let requests = 0
  let status: number | undefined
  let idle = false
  let loaded = false
  let landed = address
  let sentAway: string | undefined
  cdp.on((message) => {
    if (message.method === "Target.targetCreated") {
      const info = message.params?.targetInfo
      // Popups and new windows are closed as they open.
      if (info && info.targetId !== targetId && info.type === "page") void cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => undefined)
      return
    }
    if (message.sessionId !== sessionId) return
    switch (message.method) {
      case "Fetch.requestPaused": {
        requests += 1
        const { requestId, request, resourceType } = message.params
        const allowed = requestAllowed(String(request?.url ?? ""), resourceType, requests)
        void cdp.send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", allowed ? { requestId } : { requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => undefined)
        return
      }
      case "Page.javascriptDialogOpening":
        void cdp.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => undefined)
        return
      case "Network.responseReceived":
        if (message.params?.type === "Document" && message.params?.frameId === targetId) status = message.params.response?.status
        return
      case "Page.lifecycleEvent":
        if (message.params?.frameId === targetId && message.params?.name === "networkAlmostIdle") idle = true
        return
      case "Network.requestWillBeSent":
        // A site may send the browser, or a frame of the page, to its anti-bot page by script.
        if (message.params?.type === "Document" && typeof message.params.request?.url === "string") {
          sentAway ??= landedBlocked(message.params.request.url)
        }
        return
      case "Page.navigatedWithinDocument":
        if (message.params?.frameId === targetId && typeof message.params.url === "string") landed = message.params.url
        return
      case "Page.frameNavigated":
        if (message.params?.frame?.id === targetId && typeof message.params.frame.url === "string") landed = message.params.frame.url
        return
      case "Page.loadEventFired":
        loaded = true
        return
    }
  })
  await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined)
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId)
  await cdp.send("Network.enable", {}, sessionId)
  await cdp.send("Page.enable", {}, sessionId)
  await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId)
  const navigated = await cdp.send("Page.navigate", { url: address }, sessionId)
  if (navigated.errorText) {
    const host = new URL(address).hostname
    return {
      _tag: "Unread",
      reason: session.proxy?.refused.has(host) ? "its host name leads to an address that is not public" : "the site could not be reached",
    }
  }
  // The page has settled once its network is nearly idle, or a moment after it loaded.
  let loadedAt: number | undefined
  while (Date.now() < deadline - 1_000) {
    if (idle) break
    if (loaded) {
      loadedAt ??= Date.now()
      if (Date.now() - loadedAt > 3_000) break
    }
    await sleep(100)
  }
  // Scripts often fill the page, or send it away, just after the network settles.
  await sleep(Math.max(0, Math.min(1_000, deadline - Date.now() - 500)))
  const blocked = sentAway ?? landedBlocked(landed)
  if (blocked !== undefined) return { _tag: "Unread", reason: blocked }
  if (status === 401 || status === 403 || status === 429) return { _tag: "Unread", reason: `the site refused automated reading (HTTP ${status})` }
  if (status !== undefined && (status < 200 || status >= 300)) return { _tag: "Unread", reason: `the site answered with HTTP ${status}` }
  const evaluated = await cdp.send("Runtime.evaluate", { expression: LINKS_SCRIPT, returnByValue: true }, sessionId)
  const page = evaluated.result?.value as { html: string; body: string; title: string; links: Array<{ text: string; href: string }> } | undefined
  if (page === undefined) return { _tag: "Unread", reason: "the page could not be read in the browser" }
  const sentAfter = sentAway ?? landedBlocked(landed)
  if (sentAfter !== undefined) return { _tag: "Unread", reason: sentAfter }
  if (ANTI_BOT.test(page.title) || ANTI_BOT.test(page.html.slice(0, 200_000))) {
    return { _tag: "Unread", reason: "the site answered with an anti-bot check (CAPTCHA) instead of the page" }
  }
  const text = renderedText(page, max)
  return text.length > 0 ? { _tag: "Read", text } : { _tag: "Unread", reason: "the page has no readable text, even rendered in a browser" }
}

/** A render that failed, or ran out of time, before it could say anything about the page. */
class RenderFailed extends Data.TaggedError("RenderFailed")<{ readonly timedOut: boolean }> {}

/**
 * A page rendered in this machine's browser: its readable text and main links, or why it can't be read.
 * At most two render at once; each is given `timeoutMs` in all, and its browser is always closed.
 */
export const renderPage = (address: string, options: RenderOptions): Effect.Effect<PageRead> => {
  const browser = systemBrowser()
  if (browser === undefined) return Effect.succeed({ _tag: "Unread", reason: "no browser was found on this computer to render it" })
  try {
    if (pageUrlProblem(new URL(address)) !== undefined) return Effect.succeed({ _tag: "Unread", reason: "its address is not a public web address" })
  } catch {
    return Effect.succeed({ _tag: "Unread", reason: "its address is not a valid web address" })
  }
  return renders.withPermits(1)(
    Effect.acquireUseRelease(
      Effect.sync((): Session => ({ ended: false })),
      (session) =>
        Effect.tryPromise({
          try: async () => {
            const deadline = Date.now() + options.timeoutMs
            session.starting = startSession(browser, session, deadline)
            const cdp = await session.starting
            return await renderWith(cdp, session, address, options, deadline)
          },
          catch: () => new RenderFailed({ timedOut: false }),
        }).pipe(
          Effect.timeoutFail({ duration: options.timeoutMs, onTimeout: () => new RenderFailed({ timedOut: true }) }),
          Effect.catchAll((failure) => Effect.succeed<PageRead>({
            _tag: "Unread",
            reason: failure.timedOut
              ? `it did not finish rendering within ${Math.round(options.timeoutMs / 1000)} seconds`
              : "the browser could not render it",
          })),
        ),
      (session) => Effect.promise(() => endSession(session)),
    )
  )
}
