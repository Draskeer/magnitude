import { useState } from "react"
import { Cause, Option } from "effect"
import { Result, useAtomSet, useAtomValue } from "@effect-atom/atom-react"
import { useAgentClient } from "@magnitudedev/client-common"
import {
  ServerSettingsFailed,
  WEB_SEARCH_MAX_READ_PAGES,
  WEB_SEARCH_MAX_RESULTS,
  webSearchUrlProblem,
  type WebSearchCategory,
  type WebSearchRenderMode,
  type WebSearchSettings,
} from "@magnitudedev/sdk"
import { GlobeIcon } from "@phosphor-icons/react"
import { ErrorNotice } from "./error-notice"
import { SettingsGroup, SettingsRow } from "./settings-row"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select"
import { Skeleton } from "./ui/skeleton"
import { Switch } from "./ui/switch"

const resultOptions = Array.from({ length: WEB_SEARCH_MAX_RESULTS }, (_, index) => ({
  value: String(index + 1),
  label: index === 0 ? "1 result" : `${index + 1} results`,
}))

const categoryOptions: ReadonlyArray<{ readonly value: WebSearchCategory; readonly label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "general", label: "General" },
  { value: "news", label: "News" },
]

const LANGUAGES: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "fr", label: "French (fr)" },
  { value: "en", label: "English (en)" },
  { value: "es", label: "Spanish (es)" },
  { value: "de", label: "German (de)" },
  { value: "it", label: "Italian (it)" },
  { value: "pt", label: "Portuguese (pt)" },
  { value: "nl", label: "Dutch (nl)" },
  { value: "auto", label: "Automatic" },
  { value: "all", label: "All languages" },
]

/** The language choices, with a hand-edited language kept so it is shown and preserved. */
const languageOptions = (current: string) =>
  LANGUAGES.some((option) => option.value === current) ? LANGUAGES : [...LANGUAGES, { value: current, label: current }]

const renderOptions: ReadonlyArray<{ readonly value: WebSearchRenderMode; readonly label: string }> = [
  { value: "off", label: "Off" },
  { value: "fallback", label: "Fallback" },
  { value: "always", label: "Always" },
]

/** The time choices for a render, with a hand-edited value kept so it is shown and preserved. */
const renderTimeoutOptions = (current: number) =>
  [...new Set([10, 15, 20, 30, 45, 60, current])].sort((a, b) => a - b).map((seconds) => ({ value: String(seconds), label: `${seconds} seconds` }))

const readPageOptions = Array.from({ length: WEB_SEARCH_MAX_READ_PAGES + 1 }, (_, count) => ({
  value: String(count),
  label: count === 0 ? "Off (snippets only)" : count === 1 ? "First page" : `First ${count} pages`,
}))

/** A settings mutation's failure as a sentence, once it has settled. */
const failureText = (state: Result.Result<unknown, unknown>, fallback: string) =>
  !state.waiting && Result.isFailure(state)
    ? Option.match(Cause.failureOption(state.cause), {
        onSome: (error) => (error instanceof ServerSettingsFailed ? error.message : fallback),
        onNone: () => fallback,
      })
    : undefined

/** Whether Chat can search the web: the instance is saved and turned on. */
export function useWebSearchAvailable(): boolean {
  const client = useAgentClient()
  const settings = useAtomValue(client.Configuration.GetWebSearch({})).result
  return Result.isSuccess(settings) && settings.value.enabled
}

/** Settings → Web search: the SearXNG instance Chat searches with. */
export function WebSearchSettingsSection() {
  const client = useAgentClient()
  const settings = useAtomValue(client.Configuration.GetWebSearch({})).result
  if (Result.isFailure(settings)) {
    return <ErrorNotice title="Couldn’t read the web search settings" description="Check access to the Magnitude configuration and try again." />
  }
  if (!Result.isSuccess(settings)) {
    return <SettingsGroup><SettingsRow label="Web search in Chat" control={<Skeleton aria-hidden="true" className="h-5 w-8" />} /></SettingsGroup>
  }
  // The address field restarts from the saved address whenever it changes.
  return <WebSearchForm key={settings.value.url} saved={settings.value} />
}

function WebSearchForm({ saved }: { readonly saved: WebSearchSettings }) {
  const client = useAgentClient()
  const save = useAtomSet(client.Configuration.SetWebSearch)
  const saving = useAtomValue(client.Configuration.SetWebSearch)
  const test = useAtomSet(client.Configuration.TestWebSearch)
  const testing = useAtomValue(client.Configuration.TestWebSearch)
  const [url, setUrl] = useState(saved.url)
  const [tested, setTested] = useState(false)
  const problem = webSearchUrlProblem(url)
  const urlChanged = url !== saved.url
  const busy = saving.waiting
  const commit = (change: Partial<WebSearchSettings>) =>
    save({ ...saved, ...(problem === undefined ? { url } : {}), ...change })
  const commitUrl = () => {
    if (urlChanged && problem === undefined) commit({ url })
  }
  const saveError = failureText(saving, "Your previous web search settings are still in use.")
  const testError = failureText(testing, "The test search could not be run.")
  const testResult = tested && !testing.waiting && Result.isSuccess(testing) ? testing.value : undefined
  return <>
    <SettingsGroup>
      <SettingsRow
        label="Web search in Chat"
        hint={<>Lets Chat search the web through your SearXNG instance. Turn it on for a chat with the <GlobeIcon aria-label="globe" className="inline size-3.5 align-[-2px]" /> button beside the message box. Links in your message are then read directly.</>}
        alert={saveError !== undefined ? <ErrorNotice title="The web search settings weren’t saved" description={saveError} /> : undefined}
        control={<Switch aria-label="Web search in Chat" checked={saved.enabled} disabled={busy} onCheckedChange={(checked) => commit({ enabled: checked })} />}
      />
      <SettingsRow
        label="SearXNG address"
        hint={<>The instance must allow JSON results: add <code>json</code> to <code>search.formats</code> in its settings.yml.</>}
        alert={urlChanged && problem !== undefined ? <p role="alert" className="text-xs text-red-600 dark:text-red-400">{problem}</p> : undefined}
        control={<>
          <Input
            aria-label="SearXNG address"
            aria-invalid={urlChanged && problem !== undefined}
            className="w-64"
            value={url}
            spellCheck={false}
            placeholder="http://127.0.0.1:8888"
            disabled={busy}
            onChange={(event) => { setUrl(event.target.value); setTested(false) }}
            onBlur={commitUrl}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commitUrl() } }}
          />
          {urlChanged && <Button size="sm" disabled={busy || problem !== undefined} onClick={commitUrl}>Save</Button>}
        </>}
      />
      <SettingsRow
        label="Results per search"
        hint="More results give the model more to read, and take more of its context."
        control={<Select
          items={resultOptions}
          value={String(saved.maxResults)}
          disabled={busy}
          onValueChange={(next) => {
            const parsed = Number(next)
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= WEB_SEARCH_MAX_RESULTS && parsed !== saved.maxResults) commit({ maxResults: parsed })
          }}
        >
          <SelectTrigger aria-label="Results per search" className="w-32 text-[13px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {resultOptions.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>}
      />
      <SettingsRow
        label="Category"
        hint="Auto searches recent news when a message asks for news or today’s events, and the general web otherwise."
        control={<Select
          items={categoryOptions}
          value={saved.category}
          disabled={busy}
          onValueChange={(next) => {
            const chosen = categoryOptions.find((option) => option.value === next)
            if (chosen !== undefined && chosen.value !== saved.category) commit({ category: chosen.value })
          }}
        >
          <SelectTrigger aria-label="Category" className="w-32 text-[13px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {categoryOptions.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>}
      />
      <SettingsRow
        label="Language"
        hint="The language SearXNG searches in and pages are asked for."
        control={<Select
          items={languageOptions(saved.language)}
          value={saved.language}
          disabled={busy}
          onValueChange={(next) => {
            const chosen = languageOptions(saved.language).find((option) => option.value === next)
            if (chosen !== undefined && chosen.value !== saved.language) commit({ language: chosen.value })
          }}
        >
          <SelectTrigger aria-label="Language" className="w-40 text-[13px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {languageOptions(saved.language).map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>}
      />
      <SettingsRow
        label="Read result pages"
        hint="Reads the text of the first results so the model sees their content, not only a snippet. Only public web addresses are read."
        control={<Select
          items={readPageOptions}
          value={String(saved.readPages)}
          disabled={busy}
          onValueChange={(next) => {
            const parsed = Number(next)
            if (Number.isInteger(parsed) && parsed >= 0 && parsed <= WEB_SEARCH_MAX_READ_PAGES && parsed !== saved.readPages) commit({ readPages: parsed })
          }}
        >
          <SelectTrigger aria-label="Read result pages" className="w-44 text-[13px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {readPageOptions.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>}
      />
      <SettingsRow
        label="Render pages with a browser (for JavaScript sites)"
        hint="Opens pages in the Chrome, Edge or Chromium already on this computer, without your profile or cookies, so the model sees pages built by JavaScript. Fallback renders only pages a plain read finds nearly empty. Sites that block automated browsers stay unread."
        control={<Select
          items={renderOptions}
          value={saved.renderPages}
          disabled={busy}
          onValueChange={(next) => {
            const chosen = renderOptions.find((option) => option.value === next)
            if (chosen !== undefined && chosen.value !== saved.renderPages) commit({ renderPages: chosen.value })
          }}
        >
          <SelectTrigger aria-label="Render pages with a browser" className="w-32 text-[13px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {renderOptions.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>}
      />
      {saved.renderPages !== "off" && <SettingsRow
        nested
        label="Browser time per page"
        control={<Select
          items={renderTimeoutOptions(saved.renderTimeoutSeconds)}
          value={String(saved.renderTimeoutSeconds)}
          disabled={busy}
          onValueChange={(next) => {
            const parsed = Number(next)
            if (Number.isInteger(parsed) && parsed >= 5 && parsed <= 60 && parsed !== saved.renderTimeoutSeconds) commit({ renderTimeoutSeconds: parsed })
          }}
        >
          <SelectTrigger aria-label="Browser time per page" className="w-32 text-[13px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {renderTimeoutOptions(saved.renderTimeoutSeconds).map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>}
      />}
      <SettingsRow
        label="Accept cookie consent when reading pages"
        hint="Reads YouTube and Google pages that otherwise show only their consent page, by sending them their « Reject all » consent cookie (SOCS), to those sites only. No cookie of yours is ever sent and none is kept. Other sites’ banners are not handled: a page they hide stays unread."
        control={<Switch aria-label="Accept cookie consent when reading pages" checked={saved.acceptConsent} disabled={busy} onCheckedChange={(checked) => commit({ acceptConsent: checked })} />}
      />
      <SettingsRow
        label="Test the instance"
        hint={testResult !== undefined
          ? `SearXNG answered with ${testResult.results === 1 ? "1 result" : `${testResult.results} results`}${saved.readPages > 0 ? `; ${testResult.pagesRead} ${testResult.pagesRead === 1 ? "page" : "pages"} read` : ""}${saved.renderPages === "off" ? "" : testResult.browser === null ? "; no browser found to render JavaScript pages" : `; JavaScript pages render in ${testResult.browser}`}.`
          : "Runs one search with the address above, saved or not."}
        alert={tested && testError !== undefined ? <ErrorNotice title="The test search failed" description={testError} /> : undefined}
        control={<Button
          size="sm"
          variant="outline"
          disabled={testing.waiting || problem !== undefined}
          onClick={() => { setTested(true); test({ ...saved, url }) }}
        >
          {testing.waiting ? "Testing…" : "Test"}
        </Button>}
      />
    </SettingsGroup>
  </>
}

/** The composer's switch for searching the web before this chat's next responses. */
export function WebSearchToggle({ on, disabled, onChange }: {
  readonly on: boolean
  readonly disabled?: boolean
  readonly onChange: (on: boolean) => void
}) {
  return <Button
    type="button"
    size="sm"
    variant="ghost"
    aria-pressed={on}
    aria-label="Search the web"
    title={on ? "Web search is on for this chat" : "Search the web before answering"}
    disabled={disabled}
    onClick={() => onChange(!on)}
    className={on ? "text-blue-700 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300" : undefined}
  >
    <GlobeIcon weight={on ? "fill" : "regular"} />
    Web
  </Button>
}
