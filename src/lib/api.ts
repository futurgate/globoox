import { trackApiRequest, trackTranslateStreamClient } from './posthog'
import { setCachedBookMeta } from './contentCache'
import { createReadingPositionWriter } from './readingPositionWriter'
import { getShareToken } from './shareNavigation'
import { hasExplicitAnalyticsOptOut } from './cookieConsent'
export { getShareToken } from './shareNavigation'

// In browser we must call local Next.js API routes (/api/*), so auth can be injected by proxy.
// Direct backend calls are allowed only during server-side execution.
// Browser: '' (empty) → calls /api/* routes which proxy to backend
// Server: API_URL or NEXT_PUBLIC_API_URL → direct backend calls (for SSR/SSG)
const API_URL = typeof window === 'undefined' ? (process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || '') : ''

export interface ApiBook {
  id: string
  title: string
  author: string | null
  cover_url: string | null
  original_language: string | null
  available_languages: string[]
  selected_language?: string | null
  status: string
  created_at: string
  is_own?: boolean
}

// Simple in-memory cache for book metadata to avoid spinners during in-app navigation.
const bookByIdCache = new Map<string, ApiBook>()

export function getCachedBookById(id: string): ApiBook | undefined {
  return bookByIdCache.get(id)
}

export interface ApiChapter {
  id: string
  book_id: string
  index: number
  title: string
  translations?: Record<string, string>
  depth: number
  parent_id: string | null
  first_block_id: string | null
  created_at: string
}

interface BaseBlock {
  id: string
  position: number
  parentId?: string
  partIndex?: number
  isFirstPart?: boolean
  isLastPart?: boolean
  targetLangReady?: boolean
  isTranslated?: boolean // True if block already has translation for requested language
  is_pending?: boolean // True if translation is pending on the server
}

/** Inline emphasis / line-break marks over a block's plain `text` (offsets into it). */
export type InlineMark =
  | { t: 'em'; s: number; e: number }
  | { t: 'strong'; s: number; e: number }
  | { t: 'br'; o: number }

export interface ParagraphBlock extends BaseBlock {
  type: 'paragraph'
  text: string
  marks?: InlineMark[]
}

export interface HeadingBlock extends BaseBlock {
  type: 'heading'
  level: 1 | 2 | 3 | 4 | 5 | 6
  text: string
  marks?: InlineMark[]
}

export interface QuoteBlock extends BaseBlock {
  type: 'quote'
  text: string
  marks?: InlineMark[]
}

export interface ListBlock extends BaseBlock {
  type: 'list'
  ordered: boolean
  items: string[]
}

export interface ImageBlock extends BaseBlock {
  type: 'image'
  src: string
  alt: string
  caption?: string
}

export interface HrBlock extends BaseBlock {
  type: 'hr'
}

export type ContentBlock =
  | ParagraphBlock
  | HeadingBlock
  | QuoteBlock
  | ListBlock
  | ImageBlock
  | HrBlock

export interface TranslateRequest {
  lang: string
  blockIds: string[]
  anchorBlockId?: string | null
  direction?: 'up' | 'down'
}

export interface TranslatedBlockResult {
  blockId: string
  status: 'ok' | 'error'
  cache: 'hit' | 'miss'
  translatedText: string
  reason?: string
  retryable?: boolean
}

export interface TranslateDoneEvent {
  event: 'translate_done'
  chapterId: string
  lang: string
  hits: number
  misses: number
  errors: number
  llmCalls: number
  totalDurationMs: number
  tokensIn: number
  tokensOut: number
  retries: number
  fallbacks: number
  totalTokens: number
  totalBlocks: number
  cacheHitRate: number
  errorRate: number
  estimatedCost: number
}

function normalizeContentBlock(block: ContentBlock): ContentBlock {
  if (block.type === 'image' || block.type === 'hr') {
    return {
      ...block,
      targetLangReady: true,
      isTranslated: true,
      is_pending: false,
    }
  }

  const targetLangReady = block.targetLangReady ?? (block.isTranslated === true)
  return {
    ...block,
    targetLangReady,
    isTranslated: targetLangReady,
    is_pending: !targetLangReady,
  }
}

export type TranslateStreamMessage = TranslatedBlockResult | TranslateDoneEvent

export type BlockTextPayload =
  | { blockId: string; type: 'paragraph' | 'quote' | 'heading'; text: string }
  | { blockId: string; type: 'list'; items: string[] }

export interface FetchBlockTextsResponse {
  chapterId: string
  lang: string
  ok: BlockTextPayload[]
  missing: string[]
  pending?: string[]
}

export interface ReadingPosition {
  book_id: string
  chapter_id: string | null
  block_id: string | null
  block_position: number | null
  sentence_index?: number | null
  total_blocks?: number | null
  lang: string | null
  updated_at: string | null
}

export interface SaveReadingPositionRequest {
  chapter_id: string
  block_id?: string | null
  block_position?: number | null
  sentence_index?: number | null
  lang?: string | null
  updated_at_client?: string
}

export interface SaveReadingPositionResponse {
  success: boolean
  persisted: boolean
  reason?: 'stale_client'
  book_id?: string
  chapter_id?: string
  block_id?: string | null
  block_position?: number | null
  content_version?: number
  total_blocks?: number
  updated_at?: string
}

export interface BookReadingProgress {
  book_id: string
  chapter_id: string | null
  block_id: string | null
  block_position: number | null
  total_blocks: number
  content_version: number
  updated_at: string | null
}

const GET_CACHE_TTL_MS = 2000
const inflightGetRequests = new Map<string, Promise<unknown>>()
const recentGetResponses = new Map<string, { expiresAt: number; value: unknown }>()
const inflightChromeTranslationRequests = new Map<string, Promise<unknown>>()
let browserTokenGeneration = 0
let browserTokenCache: { token: string | null; expiresAt: number } | null = null
const ACCESS_TOKEN_STORAGE_KEY = 'globoox:access_token'
let lastBooksAuthWarnAt = 0

/**
 * Cache scope key for unauthenticated users. In share mode it is namespaced by
 * token so a curated library never bleeds into (or out of) the normal guest cache.
 */
export function getGuestScopeKey(): string {
  const token = getShareToken()
  return token ? `share:${token}` : 'guest'
}

/** Append `?share=<token>` to /api/books requests when a share token is active. */
function withShareToken(path: string): string {
  if (!path.startsWith('/api/books')) return path
  const token = getShareToken()
  if (!token) return path
  const sep = path.includes('?') ? '&' : '?'
  return `${path}${sep}share=${encodeURIComponent(token)}`
}

// Reading position cache with TTL (30 seconds)
const POSITION_CACHE_TTL_MS = 30000
const positionCache = new Map<string, { data: ReadingPosition; expiresAt: number }>()
const positionVersions = new Map<string, number>()
let positionGeneration = 0
const positionWriter = createReadingPositionWriter()
const positionKey = (scope: string, bookId: string) => `${scope}::${bookId}`
const nextPositionVersion = (key: string) => {
  const version = (positionVersions.get(key) ?? 0) + 1
  positionVersions.set(key, version)
  return version
}

/** Clears the entire reading-position cache (used by useSyncCheck on cross-device sync) */
export function positionCacheInvalidateAll() {
  positionCache.clear()
  positionGeneration += 1
}


function buildGetCacheKey(path: string, options?: RequestInit): string | null {
  const method = (options?.method ?? 'GET').toUpperCase()
  if (method !== 'GET') return null
  // Books payload is auth-sensitive and can race immediately after login.
  // Skip short-lived response cache to avoid guest/auth mixing in UI state.
  if (path.startsWith('/api/books') || path.startsWith('/api/jobs/')) return null
  const body = typeof options?.body === 'string' ? options.body : ''
  return `${path}::${body}`
}

function readerSessionStorageKey() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  return url ? 'sb-' + new URL(url).hostname.split('.')[0] + '-auth-token' : null
}

interface StoredReaderSession { access_token: string; refresh_token?: string }

function findStoredReaderSession(value: unknown): StoredReaderSession | null {
  if (!value) return null
  if (typeof value === 'string') {
    try { return findStoredReaderSession(JSON.parse(value)) } catch { return null }
  }
  if (typeof value !== 'object') return null
  const item = value as Record<string, unknown>
  if (typeof item.access_token === 'string' && item.access_token) {
    return { access_token: item.access_token, refresh_token: typeof item.refresh_token === 'string' ? item.refresh_token : undefined }
  }
  for (const nested of Object.values(item)) {
    const session = findStoredReaderSession(nested)
    if (session) return session
  }
  return null
}

export function clearBrowserAccessTokenCache() {
  browserTokenGeneration++
  browserTokenCache = null
}

export function forgetLegacyBrowserSession() {
  clearBrowserAccessTokenCache()
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(ACCESS_TOKEN_STORAGE_KEY)
    const key = readerSessionStorageKey()
    if (key) window.localStorage.removeItem(key)
  } catch {
    // Storage can be disabled even when the signed-in cookie was available.
  }
}

export function getStoredReaderAccessToken(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const key = readerSessionStorageKey()
    return window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY) ||
      (key && findStoredReaderSession(window.localStorage.getItem(key))?.access_token) || null
  } catch {
    return null
  }
}

/** Check only for this project's cookie (including SSR chunks). The server validates it. */
export function hasReaderSessionCookie(): boolean {
  const key = readerSessionStorageKey()
  return Boolean(key && typeof document !== 'undefined' && document.cookie.split(';').some(cookie => {
    const name = cookie.trimStart().split('=', 1)[0]
    return name === key || (name.startsWith(key + '.') && /^\d+$/.test(name.slice(key.length + 1)))
  }))
}

export async function getBrowserAccessToken(): Promise<string | null> {
  if (typeof window === 'undefined') return null
  const now = Date.now()
  if (browserTokenCache && browserTokenCache.expiresAt > now) return browserTokenCache.token

  const generation = browserTokenGeneration
  let token: string | null = null
  try {
    const { createClient } = await import('@/lib/supabase/client')
    const { data: { session } } = await createClient().auth.getSession()
    token = session?.access_token ?? null
  } catch {
    // A legacy reader session can exist without a Supabase browser session.
  }
  if (!token) token = getStoredReaderAccessToken()
  if (generation !== browserTokenGeneration) return getBrowserAccessToken()
  browserTokenCache = { token, expiresAt: now + 3000 }
  return token
}

/** An older reader stored a refreshable Supabase session on this origin in localStorage.
 * Only claim that session when its access token is the credential Studio just tried. */
export async function renewLegacyReaderSession(rejectedToken: string | null, signal: AbortSignal): Promise<string | null> {
  const key = readerSessionStorageKey()
  if (!key || !rejectedToken) return null
  let raw: string | null
  try { raw = window.localStorage.getItem(key) } catch { return null }
  const stored = findStoredReaderSession(raw)
  if (!stored?.refresh_token || stored.access_token !== rejectedToken) return null

  const { createClient } = await import('@/lib/supabase/client')
  const auth = createClient().auth
  const current = await auth.getSession()
  signal.throwIfAborted()
  if (current.data.session) return current.data.session.access_token
  const standalone = window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY)
  if (window.localStorage.getItem(key) !== raw || (standalone && standalone !== rejectedToken)) return null

  // GoTrue rotates the old credential and @supabase/ssr writes the current host's cookie.
  const renewed = await auth.refreshSession({ refresh_token: stored.refresh_token })
  if (renewed.error && (renewed.error.status === 0 || (renewed.error.status ?? 0) >= 500)) {
    throw new Error('Сервис входа временно недоступен.')
  }
  const session = renewed.data.session
  if (!session) return null
  if (window.localStorage.getItem(key) === raw) window.localStorage.removeItem(key)
  if (window.localStorage.getItem(ACCESS_TOKEN_STORAGE_KEY) === rejectedToken) window.localStorage.removeItem(ACCESS_TOKEN_STORAGE_KEY)
  clearBrowserAccessTokenCache()
  return session.access_token
}

/** Retains HTTP status without changing existing Error/message consumers. */
export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'ApiRequestError'
  }
}

async function request<T>(path: string, options?: RequestInit, capturedShare?: string | null): Promise<T> {
  const key = buildGetCacheKey(path, options)
  if (key) {
    const cached = recentGetResponses.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.value as T
    recentGetResponses.delete(key)

    const inflight = inflightGetRequests.get(key)
    if (inflight) return inflight as Promise<T>
  }

  const fetchPromise = (async () => {
    const hasBody = typeof options?.body === 'string' && options.body.length > 0
    const baseHeaders = hasBody
      ? { 'Content-Type': 'application/json', ...(options?.headers || {}) }
      : { ...(options?.headers || {}) }

    const headers = new Headers(baseHeaders as HeadersInit)
    if (typeof window !== 'undefined' && hasExplicitAnalyticsOptOut()) {
      headers.set('X-Product-Analytics', 'denied')
    }
    if (!headers.has('Authorization')) {
      const token = await getBrowserAccessToken()
      if (token) headers.set('Authorization', `Bearer ${token}`)
    }

    const method = (options?.method ?? 'GET').toUpperCase()
    const startTime = performance.now()
    let statusCode: number | undefined

    try {
      const scopedPath = capturedShare === undefined ? withShareToken(path)
        : capturedShare ? `${path}${path.includes('?') ? '&' : '?'}share=${encodeURIComponent(capturedShare)}` : path
      const res = await fetch(`${API_URL}${scopedPath}`, {
        ...options,
        headers,
      })
      statusCode = res.status

      if (typeof window !== 'undefined' && path.startsWith('/api/books')) {
        const authHeader = res.headers.get('x-authenticated')
        if (authHeader === 'false') {
          const now = Date.now()
          if (now - lastBooksAuthWarnAt > 10000) {
            lastBooksAuthWarnAt = now
            console.warn('[api] /api/books responded as unauthenticated', { path, status: res.status })
          }
        }
      }

      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new ApiRequestError(body.message || `Request failed: ${res.status}`, res.status)
      }

      const data = await res.json()
      if (key) {
        recentGetResponses.set(key, {
          expiresAt: Date.now() + GET_CACHE_TTL_MS,
          value: data,
        })
      }

      const durationMs = performance.now() - startTime
      trackApiRequest(path, method, durationMs, true, statusCode)

      return data as T
    } catch (error) {
      const durationMs = performance.now() - startTime
      trackApiRequest(path, method, durationMs, false, statusCode)
      throw error
    }
  })()

  if (!key) return fetchPromise

  inflightGetRequests.set(key, fetchPromise as Promise<unknown>)
  try {
    return await fetchPromise
  } finally {
    inflightGetRequests.delete(key)
  }
}

/**
 * Admin-only: download the fully-translated book as an EPUB for the given
 * language. Triggers a browser file download. Bypasses the JSON `request()`
 * wrapper because the response is binary. Throws with a readable message when
 * the book is not 100% translated (backend 409) or the request otherwise fails.
 */
/**
 * Parse the download filename from Content-Disposition. Prefers the RFC 5987
 * `filename*=UTF-8''<percent-encoded>` form (carries non-ASCII, e.g. Cyrillic)
 * over the ASCII `filename="…"` fallback.
 */
function filenameFromDisposition(disposition: string, fallback: string): string {
  const star = disposition.match(/filename\*=UTF-8''([^;]+)/i)
  if (star?.[1]) {
    try { return decodeURIComponent(star[1].trim()) } catch { /* fall through */ }
  }
  return disposition.match(/filename="?([^";]+)"?/i)?.[1] || fallback
}

/** Download a ZIP of the whole series' translated EPUBs (admin). */
export async function downloadSeriesTranslated(seriesId: string, lang: string): Promise<{ skipped: number[] }> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/series/${seriesId}/download-translated?lang=${encodeURIComponent(lang)}`, { headers })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Download failed: ${res.status}`)
  }
  const blob = await res.blob()
  const disposition = res.headers.get('content-disposition') || ''
  const filename = filenameFromDisposition(disposition, `series-${lang}.zip`)
  const skippedHeader = res.headers.get('x-skipped-volumes') || ''
  const skipped = skippedHeader ? skippedHeader.split(',').map(Number).filter((n) => Number.isFinite(n)) : []

  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  return { skipped }
}

export async function downloadTranslatedEpub(bookId: string, lang: string): Promise<void> {
  const path = `/api/books/${bookId}/download-translated?lang=${encodeURIComponent(lang)}`
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const res = await fetch(`${API_URL}${withShareToken(path)}`, { headers })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Download failed: ${res.status}`)
  }

  const blob = await res.blob()
  const disposition = res.headers.get('content-disposition') || ''
  const filename = filenameFromDisposition(disposition, `book-${lang}.epub`)

  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

// ── Full-book fiction translation (admin) ──────────────────────────────────

export type FictionProgressEvent = {
  type: 'book_start' | 'chapter_start' | 'chapter_done' | 'chapter_error' | 'book_done' | 'stopped' | 'glossary_scope'
  chapterId?: string
  index?: number
  title?: string | null
  blocks?: number
  parsed?: number
  done?: number
  totalChapters?: number
  error?: string
  // 'stopped' events (user Stop or the backend call-budget guard): the run halted
  // early. `reason` says which; `message` is the human explanation to surface;
  // `calls`/`callBudget` report how far the run got against its ceiling.
  reason?: 'user' | 'budget'
  message?: string
  calls?: number
  callBudget?: number
  // glossary_scope: which glossary entries were sent for this chapter (point 2
  // principle 2), so a human can check that declined forms still pull their entry.
  entriesIn?: number
  entriesOut?: number
  names?: string[]
  terms?: string[]
}

export type FictionProgress = {
  bookId: string
  lang: string
  state: 'idle' | 'running' | 'complete'
  totalChapters: number
  counts: { pending: number; translating: number; done: number; error: number }
  percent: number
  chapters: Array<{
    chapter_id: string
    status: string
    error: string | null
    updated_at: string
    // Persisted per-chapter glossary scope (point 2 principle 2), so the "glossary
    // sent per chapter" log is reviewable after the run, not just live.
    glossary_scope?: {
      index: number
      title: string | null
      entriesIn: number
      entriesOut: number
      names: string[]
      terms: string[]
    } | null
  }>
}

/**
 * Start a full-book fiction translation and stream per-chapter progress.
 * Admin only (gated on the backend). Reads the NDJSON stream and invokes
 * onEvent for each line until the stream ends.
 */
export async function startFictionTranslation(
  bookId: string,
  lang: string,
  onEvent: (ev: FictionProgressEvent) => void,
  opts: { useGlossary?: boolean; overwrite?: boolean; model?: string; signal?: AbortSignal } = {},
): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const res = await fetch(`${API_URL}/api/books/${bookId}/translate-full-book`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      lang: lang.toUpperCase(),
      mode: 'fiction',
      useGlossary: opts.useGlossary === true,
      overwrite: opts.overwrite === true,
      // Optional per-stage model override (else the prod default).
      ...(opts.model ? { model: opts.model } : {}),
    }),
    signal: opts.signal,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Translation failed to start: ${res.status}`)
  }
  if (!res.body) throw new Error('No response body')

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const processLine = (raw: string) => {
    const t = raw.trim()
    if (!t) return
    try { onEvent(JSON.parse(t) as FictionProgressEvent) } catch { /* ignore partial line */ }
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) processLine(line)
  }
  if (buffer.trim()) processLine(buffer)
}

export type FictionHistoryEntry = {
  bookId: string
  title: string
  author: string | null
  language: string
  totalChapters: number
  doneChapters: number
  errorChapters: number
  state: 'complete' | 'partial' | 'pending'
  percent: number
  updatedAt: string
}

/**
 * Fiction translation history — one entry per (book, language). Downloadable
 * entries persist in the DB, so this survives closing/reopening the tab.
 */
export async function listFictionTranslations(): Promise<FictionHistoryEntry[]> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/books/fiction-translations`, { headers, cache: 'no-store' })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to load history: ${res.status}`)
  }
  const data = (await res.json()) as { entries?: FictionHistoryEntry[] }
  return data.entries ?? []
}

/** Poll full-book fiction translation progress (bypasses the GET cache). */
export async function getFictionProgress(bookId: string, lang: string): Promise<FictionProgress> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/translate-full-book?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch progress: ${res.status}`)
  }
  return res.json() as Promise<FictionProgress>
}

// ── Fiction glossary / style bible (admin) ──────────────────────────────────

export type BookGlossary = {
  source_language?: string
  target_language?: string
  character_voice_profiles?: Array<{
    character_id?: string
    register?: string
    speech_patterns?: string
    example_lines?: string[]
  }>
  prose_style_profile?: {
    register?: string
    domain?: string
    narrative_tense?: string
    rhythm_target?: string
    diction?: string
  }
  terminology?: Array<{ source_term?: string; preferred_translation?: string; note?: string }>
  named_entities?: Array<{ entity?: string; type?: string; preferred_target?: string; note?: string }>
}

export type GlossaryProgressEvent = {
  type: 'book_start' | 'chapter_start' | 'chapter_done' | 'chapter_error' | 'book_done'
  chapterId?: string
  index?: number
  title?: string
  done?: number
  totalChapters?: number
  resumingFrom?: number
  skipped?: boolean
  terms?: number
  names?: number
  characters?: number
  error?: string
}

export type GlossaryStatus = {
  bookId: string
  lang: string
  state: 'idle' | 'pending' | 'building' | 'done' | 'error'
  chaptersDone: number
  chaptersTotal: number
  percent: number
  error: string | null
  updatedAt?: string
  /** True when generation/overwrite is frozen for this glossary (point 2 principle 3). */
  frozen?: boolean
  glossary: BookGlossary | null
}

/**
 * Build the book-wide fiction glossary incrementally (chapter by chapter) and
 * stream per-chapter progress. Admin only (gated on the backend). Reads the
 * NDJSON stream and invokes onEvent for each line until the stream ends.
 */
export async function startGlossaryGeneration(
  bookId: string,
  lang: string,
  onEvent: (ev: GlossaryProgressEvent) => void,
  opts: { restart?: boolean; seedFromBookId?: string; seedGlossary?: string; model?: string; signal?: AbortSignal } = {},
): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const res = await fetch(`${API_URL}/api/books/${bookId}/generate-glossary`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      lang: lang.toUpperCase(),
      restart: opts.restart === true,
      // Seed a fresh build from another book's glossary (series continuity).
      ...(opts.seedFromBookId ? { seedFromBookId: opts.seedFromBookId } : {}),
      // Seed a fresh build from hand-provided glossary JSON (exclusive of seedFromBookId).
      ...(opts.seedGlossary ? { seedGlossary: opts.seedGlossary } : {}),
      // Optional per-stage model override (else the prod default).
      ...(opts.model ? { model: opts.model } : {}),
    }),
    signal: opts.signal,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Glossary generation failed to start: ${res.status}`)
  }
  if (!res.body) throw new Error('No response body')

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const processLine = (raw: string) => {
    const t = raw.trim()
    if (!t) return
    try { onEvent(JSON.parse(t) as GlossaryProgressEvent) } catch { /* ignore partial line */ }
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) processLine(line)
  }
  if (buffer.trim()) processLine(buffer)
}

/**
 * Reuse another book's finished glossary verbatim as this book's glossary (same
 * language) — no LLM, no rebuild. Marks it done so the translate path picks it up.
 */
export async function copyGlossaryFromBook(
  bookId: string,
  lang: string,
  sourceBookId: string,
): Promise<GlossaryStatus> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/books/${bookId}/copy-glossary`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ lang: lang.toUpperCase(), sourceBookId }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to copy glossary: ${res.status}`)
  }
  return res.json() as Promise<GlossaryStatus>
}

/**
 * Store a hand-provided glossary JSON for this book + language verbatim — no LLM,
 * no rebuild. Accepts either a raw JSON string or a parsed object; the backend
 * validates the shape and marks it done so the translate path picks it up.
 */
export async function setGlossaryJson(
  bookId: string,
  lang: string,
  glossary: string | BookGlossary,
): Promise<GlossaryStatus> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/books/${bookId}/set-glossary`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ lang: lang.toUpperCase(), glossary }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to save glossary: ${res.status}`)
  }
  return res.json() as Promise<GlossaryStatus>
}

/**
 * Freeze or unfreeze the book-wide fiction glossary (point 2, principle 3). A frozen
 * glossary cannot be modified by generation / set / copy (they 409) so volumes can
 * translate against a stable object. Admin only.
 */
export async function freezeGlossary(
  bookId: string,
  lang: string,
  frozen: boolean,
): Promise<{ bookId: string; lang: string; frozen: boolean }> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/books/${bookId}/glossary-freeze`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ lang: lang.toUpperCase(), frozen }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to ${frozen ? 'freeze' : 'unfreeze'} glossary: ${res.status}`)
  }
  return res.json() as Promise<{ bookId: string; lang: string; frozen: boolean }>
}

/** Fetch the current fiction glossary + build progress (bypasses cache). */
export async function getGlossary(bookId: string, lang: string): Promise<GlossaryStatus> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/generate-glossary?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch glossary: ${res.status}`)
  }
  return res.json() as Promise<GlossaryStatus>
}

// ── Fiction per-stage cost / tokens / time (admin) ──────────────────────────────

export type FictionCostStage = 'glossary' | 'translate' | 'revise' | 'reader-check' | 'correction'

/** Projected (worst-case) cost for a stage — always present. */
export type FictionStageEstimate = {
  llmCalls: number
  tokensIn: number
  tokensOut: number
  costUsd: number
  /** false when pricing for the model is approximate (family fallback / override). */
  priceKnown: boolean
}

/** Real recorded spend for a stage — null until the stage has run under cost tracking. */
export type FictionStageMeasured = {
  llmCalls: number
  tokensIn: number
  tokensOut: number
  cachedTokensIn: number
  thoughtsTokens: number
  costUsd: number
  /** Wall-clock LLM time (ms). */
  durationMs: number
  modelVersion: string | null
  startedAt: string | null
  finishedAt: string | null
}

export type FictionStageCost = {
  stage: FictionCostStage
  /** whether the stage has actually run for this book/lang */
  ran: boolean
  estimate: FictionStageEstimate
  measured: FictionStageMeasured | null
}

export type FictionCosts = {
  bookId: string
  lang: string
  stages: FictionStageCost[]
  totals: {
    estimate: { tokensIn: number; tokensOut: number; costUsd: number }
    measured: { tokensIn: number; tokensOut: number; costUsd: number; durationMs: number }
  }
  /** true when at least one stage has real recorded spend. */
  hasMeasured: boolean
}

/** Fetch per-stage LLM cost/tokens/time for a fiction book (admin, bypasses cache). */
export async function getFictionCosts(bookId: string, lang: string): Promise<FictionCosts> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/fiction-costs?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch fiction costs: ${res.status}`)
  }
  return res.json() as Promise<FictionCosts>
}

// ── Stylistic revision, Pass 2 (admin) ──────────────────────────────────────

export type RevisionProgressEvent = {
  type: 'book_start' | 'chapter_start' | 'block_done' | 'block_error' | 'chapter_done' | 'book_done'
  bookId?: string
  lang?: string
  chapterId?: string
  blockId?: string
  index?: number
  title?: string
  blocks?: number
  done?: number
  totalBlocks?: number
  totalChapters?: number
  revised?: number
  changed?: number | boolean
  skipped?: boolean
  error?: string
}

export type RevisionProgress = {
  bookId: string
  lang: string
  state: 'idle' | 'running' | 'stalled' | 'incomplete' | 'done' | 'error'
  totalBlocks: number
  revised: number
  changed: number
  percent: number
  updatedAt?: string | null
  error?: string | null
}

export type RevisionItemOutcome = 'unchanged' | 'applied' | 'approved' | 'rejected'

export type RevisionDiffEntry = {
  chapterId: string
  chapterNumber: number
  chapterTitle: string
  blockId: string
  position: number
  source: string
  draft: string
  revised: string
  changed: boolean
  outcome: RevisionItemOutcome
  rejectReason: string | null
}

export type RevisionDiff = {
  bookId: string
  lang: string
  changedOnly: boolean
  count: number
  entries: RevisionDiffEntry[]
}

/**
 * Run Pass-2 stylistic revision and stream per-block progress. Admin only
 * (gated on the backend). Reads the NDJSON stream and invokes onEvent per line.
 */
export async function startStylisticRevision(
  bookId: string,
  lang: string,
  onEvent: (ev: RevisionProgressEvent) => void,
  opts: { useGlossary?: boolean; overwrite?: boolean; model?: string; signal?: AbortSignal } = {},
): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const res = await fetch(`${API_URL}/api/books/${bookId}/revise-full-book`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      lang: lang.toUpperCase(),
      useGlossary: opts.useGlossary !== false,
      overwrite: opts.overwrite === true,
      // Optional per-stage model override (else the prod revision default).
      ...(opts.model ? { model: opts.model } : {}),
    }),
    signal: opts.signal,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Revision failed to start: ${res.status}`)
  }
  if (!res.body) throw new Error('No response body')

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const processLine = (raw: string) => {
    const t = raw.trim()
    if (!t) return
    try { onEvent(JSON.parse(t) as RevisionProgressEvent) } catch { /* ignore partial line */ }
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) processLine(line)
  }
  if (buffer.trim()) processLine(buffer)
}

/** Poll Pass-2 revision progress (bypasses cache). */
export async function getRevisionProgress(bookId: string, lang: string): Promise<RevisionProgress> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/revise-full-book?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch revision progress: ${res.status}`)
  }
  return res.json() as Promise<RevisionProgress>
}

/** Fetch the Pass-2 before/after diff (changed blocks by default). */
export async function getRevisionDiff(
  bookId: string,
  lang: string,
  opts: { changedOnly?: boolean } = {},
): Promise<RevisionDiff> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const changedOnly = opts.changedOnly === false ? '0' : '1'
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/revision-diff?lang=${encodeURIComponent(lang.toUpperCase())}&changedOnly=${changedOnly}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch revision diff: ${res.status}`)
  }
  return res.json() as Promise<RevisionDiff>
}

export type RevisionApplyResult = {
  ok: boolean
  blockId: string
  outcome: 'approved' | 'rejected'
  after?: string
}

/**
 * Review one revised block (auto-commit mode). approve accepts the applied text or
 * writes `editedText` in its place; reject reverts the block to its Pass-1 draft.
 * Admin only. Keyed by blockId. Returns the block's new outcome.
 */
export async function applyRevision(
  bookId: string,
  lang: string,
  blockId: string,
  action: 'approve' | 'reject',
  editedText?: string,
): Promise<RevisionApplyResult> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/books/${bookId}/revise-apply`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      lang: lang.toUpperCase(),
      blockId,
      action,
      ...(action === 'approve' && editedText != null ? { editedText } : {}),
    }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to ${action} revision: ${res.status}`)
  }
  return res.json() as Promise<RevisionApplyResult>
}

export type RevisionCostRun = {
  runId: string
  model: string | null
  startedAt: string | null
  finishedAt: string | null
  totals: { calls: number; tokensIn: number; tokensOut: number; costUsd: number; durationMs: number }
}

export type RevisionCostRuns = {
  bookId: string
  lang: string
  count: number
  runs: RevisionCostRun[]
}

/** Per-run Pass-2 revision cost history (newest first), for the admin cost panel. */
export async function getRevisionCostRuns(bookId: string, lang: string): Promise<RevisionCostRuns> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/revise-cost-runs?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch revision cost runs: ${res.status}`)
  }
  return res.json() as Promise<RevisionCostRuns>
}

// ── Reader-check QA pass (admin) ────────────────────────────────────────────────

export type ReaderCheckProgressEvent = {
  type: 'book_start' | 'chapter_start' | 'chapter_done' | 'chapter_error' | 'book_done' | 'item' | 'anchored' | 'error'
  // Transient key tying an 'anchored' preview to its final 'item' (live stream only).
  itemId?: string
  blockId?: string | null
  index?: number
  title?: string
  totalChapters?: number
  done?: number
  found?: number
  fixed?: number
  proposed?: number
  rejected?: number
  unmatched?: number
  variant?: string
  model?: string
  resumingFrom?: number
  error?: string
  // 'item' — one journal entry, streamed the moment a place is processed.
  chapterId?: string
  chapterNumber?: number | null
  chapterTitle?: string | null
  quote?: string
  problem?: string
  severity?: string
  outcome?: 'fixed' | 'proposed' | 'rejected' | 'unmatched' | 'skipped'
  rejectReason?: string | null
  matchType?: string | null
  matchScore?: number | null
  before?: string | null
  after?: string | null
  changeNote?: string | null
}

export type ReaderCheckProgress = {
  bookId: string
  lang: string
  state: 'idle' | 'running' | 'done' | 'error'
  variant?: string | null
  model?: string | null
  chaptersDone: number
  chaptersTotal: number
  percent: number
  found: number
  fixed: number
  proposed: number
  rejected: number
  unmatched: number
  error?: string | null
  updatedAt?: string | null
}

export type ReaderCheckJournalItem = {
  id: string
  chapterId: string
  chapterNumber: number | null
  chapterTitle: string | null
  variant: string
  quote: string
  problem: string
  severity: string
  // 'correcting' is a transient live-stream state: the quote is anchored to a block
  // and the correction LLM call is in flight. It never comes back from the DB journal.
  outcome: 'fixed' | 'proposed' | 'rejected' | 'unmatched' | 'skipped' | 'correcting'
  rejectReason: string | null
  blockId: string | null
  matchType: string | null
  matchScore: number | null
  before: string | null
  after: string | null
  changeNote: string | null
  createdAt: string
}

export type ReaderCheckJournal = {
  bookId: string
  lang: string
  count: number
  counts: { fixed: number; proposed: number; rejected: number; unmatched: number; skipped: number }
  items: ReaderCheckJournalItem[]
}

export type ReaderCheckApplyResult = {
  ok: boolean
  itemId: string
  outcome: 'fixed' | 'rejected'
  after?: string
}

/**
 * Run a reader-check QA pass on an already-translated book (no re-translation) and
 * stream per-chapter progress. Admin only (gated on the backend). Reads the NDJSON
 * stream and invokes onEvent per line.
 */
export async function startReaderCheck(
  bookId: string,
  lang: string,
  onEvent: (ev: ReaderCheckProgressEvent) => void,
  opts: { model?: string; restart?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const res = await fetch(`${API_URL}/api/books/${bookId}/reader-check`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      lang: lang.toUpperCase(),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.restart ? { restart: true } : {}),
    }),
    signal: opts.signal,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Reader-check failed to start: ${res.status}`)
  }
  if (!res.body) throw new Error('No response body')

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const processLine = (raw: string) => {
    const t = raw.trim()
    if (!t) return
    try { onEvent(JSON.parse(t) as ReaderCheckProgressEvent) } catch { /* ignore partial line */ }
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) processLine(line)
  }
  if (buffer.trim()) processLine(buffer)
}

/** Poll reader-check run progress (bypasses cache). */
export async function getReaderCheckProgress(bookId: string, lang: string): Promise<ReaderCheckProgress> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/reader-check?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch reader-check progress: ${res.status}`)
  }
  return res.json() as Promise<ReaderCheckProgress>
}

/** Fetch the per-book reader-check journal (before/after + rejected places). */
export async function getReaderCheckJournal(bookId: string, lang: string): Promise<ReaderCheckJournal> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/reader-check-journal?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch reader-check journal: ${res.status}`)
  }
  return res.json() as Promise<ReaderCheckJournal>
}

// ── Reader-check per-run cost history (admin) ───────────────────────────────────

export type ReaderCheckCostStageBreakdown = {
  calls: number
  tokensIn: number
  tokensOut: number
  costUsd: number
  durationMs: number
}

export type ReaderCheckCostRun = {
  runId: string
  model: string | null
  startedAt: string | null
  finishedAt: string | null
  search: ReaderCheckCostStageBreakdown | null
  correction: ReaderCheckCostStageBreakdown | null
  totals: ReaderCheckCostStageBreakdown
}

export type ReaderCheckCostRuns = {
  bookId: string
  lang: string
  count: number
  runs: ReaderCheckCostRun[]
}

/** Per-run reader-check cost history (newest first), for the admin cost panel. */
export async function getReaderCheckCostRuns(bookId: string, lang: string): Promise<ReaderCheckCostRuns> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/reader-check-cost-runs?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch reader-check cost runs: ${res.status}`)
  }
  return res.json() as Promise<ReaderCheckCostRuns>
}

// ── Fiction per-run cost history (admin) ────────────────────────────────────────

export type FictionCostRunStage = {
  stage: 'revise' | 'reader-check' | 'correction'
  calls: number
  tokensIn: number
  tokensOut: number
  costUsd: number
  durationMs: number
}

export type FictionCostRun = {
  runId: string
  kind: 'revision' | 'reader-check'
  model: string | null
  startedAt: string | null
  finishedAt: string | null
  /** Per-stage breakdown for this run (revision = 1 stage; reader-check = up to 2). */
  stages: FictionCostRunStage[]
  /** Total across all of this run's stages. */
  total: {
    calls: number
    tokensIn: number
    tokensOut: number
    costUsd: number
    durationMs: number
  }
}

export type FictionCostRuns = {
  bookId: string
  lang: string
  count: number
  runs: FictionCostRun[]
}

/**
 * Per-run cost history for the run-tracked fiction stages (revision +
 * reader-check), newest first. Each run carries a per-stage breakdown and a
 * total across its stages. Complements the lifetime per-stage `/fiction-costs`.
 */
export async function getFictionCostRuns(bookId: string, lang: string): Promise<FictionCostRuns> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/books/${bookId}/fiction-cost-runs?lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to fetch fiction cost runs: ${res.status}`)
  }
  return res.json() as Promise<FictionCostRuns>
}

/**
 * Approve (apply) or reject one proposed reader-check correction. Admin only.
 * `editedText` (approve only) overrides the suggested text before it is written
 * into the book. Returns the item's new outcome.
 */
export async function applyReaderCheckFix(
  bookId: string,
  lang: string,
  itemId: string,
  action: 'approve' | 'reject',
  editedText?: string,
): Promise<ReaderCheckApplyResult> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/books/${bookId}/reader-check-apply`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      lang: lang.toUpperCase(),
      itemId,
      action,
      ...(action === 'approve' && editedText != null ? { editedText } : {}),
    }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to ${action} correction: ${res.status}`)
  }
  return res.json() as Promise<ReaderCheckApplyResult>
}

// ── Server prompt overrides (admin) ─────────────────────────────────────────────

export type ServerPrompt = {
  name: string
  label: string
  group: 'translate' | 'glossary' | 'revise' | 'reader-check'
  content: string
  shipped: string
  overridden: boolean
  updatedAt: string | null
}

/** List editable server prompts with their effective content + override state. */
export async function listServerPrompts(): Promise<ServerPrompt[]> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/admin/prompts`, { headers, cache: 'no-store' })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to load prompts: ${res.status}`)
  }
  const data = (await res.json()) as { prompts: ServerPrompt[] }
  return data.prompts
}

/** Save a server prompt override (used by real runs on the next run). */
export async function saveServerPrompt(name: string, content: string): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/admin/prompts`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ name, content }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to save prompt: ${res.status}`)
  }
}

/** Reset a server prompt to the shipped file (removes the override). */
export async function resetServerPrompt(name: string): Promise<void> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/admin/prompts?name=${encodeURIComponent(name)}`, {
    method: 'DELETE',
    headers,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to reset prompt: ${res.status}`)
  }
}

export type FictionStopStage = 'translate' | 'glossary' | 'revise' | 'reader-check'

/** Ask the backend to stop a running fiction stage (halts new LLM calls). */
export async function stopFictionStage(bookId: string, lang: string, stage: FictionStopStage): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/books/${bookId}/stop-stage`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ lang: lang.toUpperCase(), stage }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to stop: ${res.status}`)
  }
}

export type BookStagePrompt = {
  stage: 'glossary' | 'translate' | 'revision' | 'readerCheck' | 'correction'
  name: string        // real prompt filename used by the pipeline
  content: string     // effective (override or shipped)
  shipped: string
  overridden: boolean
}

/** The REAL pipeline prompt files for a book's direction, one per stage. */
export async function fetchBookStagePrompts(
  bookId: string,
  lang: string,
): Promise<{ bookId: string; lang: string; sourceLang: string; stages: BookStagePrompt[] }> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(
    `${API_URL}/api/admin/fiction-book-prompts?bookId=${encodeURIComponent(bookId)}&lang=${encodeURIComponent(lang.toUpperCase())}`,
    { headers, cache: 'no-store' },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to load prompts: ${res.status}`)
  }
  return res.json() as Promise<{ bookId: string; lang: string; sourceLang: string; stages: BookStagePrompt[] }>
}

export function fetchBooks(status?: string): Promise<ApiBook[]> {
  const params = status ? `?status=${encodeURIComponent(status)}` : ''
  return request<ApiBook[]>(`/api/books${params}`).then((books) => {
    for (const b of books) {
      bookByIdCache.set(b.id, b)
      // Best-effort: persist for fast reloads. Authenticated flows overwrite scoped caches when userId is known.
      void setCachedBookMeta('guest', b)
    }
    return books
  })
}

/**
 * Streamed variant of fetchBooks. Calls onBatch as each batch arrives over NDJSON,
 * resolving with the full accumulated list once the stream ends.
 *
 * Use this on first paint (no cache) so the head batch can render before the tail
 * is even fetched server-side.
 */
export async function fetchBooksStreaming(
  status: string | undefined,
  onBatch: (books: ApiBook[], isFirst: boolean) => void,
  signal?: AbortSignal
): Promise<ApiBook[]> {
  const params = new URLSearchParams()
  if (status) params.set('status', status)
  params.set('stream', '1')
  const shareToken = getShareToken()
  if (shareToken) params.set('share', shareToken)
  const path = `/api/books?${params.toString()}`

  const startTime = performance.now()
  let statusCode: number | undefined
  let isFirst = true
  const accumulated: ApiBook[] = []

  const headers = new Headers({ Accept: 'application/x-ndjson' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  try {
    const res = await fetch(`${API_URL}${path}`, { method: 'GET', headers, signal })
    statusCode = res.status

    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(
        (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
          ? body.message
          : `Request failed: ${res.status}`)
      )
    }

    const contentType = res.headers.get('content-type') ?? ''
    // Backend may fall back to plain JSON if streaming is unsupported.
    if (!contentType.includes('ndjson')) {
      const data = (await res.json()) as ApiBook[]
      for (const b of data) {
        bookByIdCache.set(b.id, b)
        void setCachedBookMeta('guest', b)
      }
      onBatch(data, true)
      trackApiRequest(path, 'GET', performance.now() - startTime, true, statusCode)
      return data
    }

    if (!res.body) throw new Error('No response body')
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const processLine = (raw: string) => {
      const trimmed = raw.trim()
      if (!trimmed) return
      let msg: { type?: string; items?: ApiBook[]; message?: string } | null = null
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'books' && Array.isArray(msg.items)) {
        for (const b of msg.items) {
          bookByIdCache.set(b.id, b)
          void setCachedBookMeta('guest', b)
        }
        accumulated.push(...msg.items)
        onBatch(msg.items, isFirst)
        isFirst = false
      } else if (msg.type === 'error') {
        throw new Error(msg.message || 'stream error')
      }
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) processLine(line)
    }
    if (buffer.trim()) processLine(buffer)

    trackApiRequest(path, 'GET', performance.now() - startTime, true, statusCode)
    return accumulated
  } catch (err) {
    trackApiRequest(path, 'GET', performance.now() - startTime, false, statusCode)
    throw err
  }
}

export function fetchBook(id: string): Promise<ApiBook> {
  // Some backend deployments expose only GET /api/books (without /api/books/:id).
  // Resolve book from list to avoid noisy 404 in reader startup.
  return request<ApiBook[]>('/api/books').then((allBooks) => {
    const book = allBooks.find((item) => item.id === id)
    if (!book) throw new Error('Book not found')
    bookByIdCache.set(book.id, book)
    void setCachedBookMeta('guest', book)
    return book
  })
}

export function createBook(data: { title: string; author?: string; cover_url?: string; source_language?: string }): Promise<ApiBook> {
  return request<ApiBook>('/api/books', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export function updateBook(id: string, data: { status?: string; title?: string; author?: string }): Promise<ApiBook> {
  return request<ApiBook>(`/api/books/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export function deleteBook(id: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(`/api/books/${id}`, {
    method: 'DELETE',
  })
}

export function fetchChapters(bookId: string): Promise<ApiChapter[]> {
  return request<ApiChapter[]>(`/api/books/${bookId}/chapters`)
}

export function translateChapterTitles(
  bookId: string,
  lang: string,
): Promise<{ results: { id: string; title: string }[] }> {
  const normalizedLang = lang.toUpperCase()
  const key = `chapter_titles::${bookId}::${normalizedLang}`
  const inflight = inflightChromeTranslationRequests.get(key)
  if (inflight) return inflight as Promise<{ results: { id: string; title: string }[] }>

  const promise = request<{ results: { id: string; title: string }[] }>(
    `/api/books/${bookId}/chapters/translate-titles`,
    { method: 'POST', body: JSON.stringify({ lang: normalizedLang }) },
  ).finally(() => {
    inflightChromeTranslationRequests.delete(key)
  })

  inflightChromeTranslationRequests.set(key, promise)
  return promise
}

export function translateBookMetadata(
  bookId: string,
  lang: string,
): Promise<{ title: string; author: string | null }> {
  const normalizedLang = lang.toUpperCase()
  const key = `book_meta::${bookId}::${normalizedLang}`
  const inflight = inflightChromeTranslationRequests.get(key)
  if (inflight) return inflight as Promise<{ title: string; author: string | null }>

  const promise = request<{ title: string; author: string | null }>(
    `/api/books/${bookId}/translate-meta`,
    { method: 'POST', body: JSON.stringify({ lang: normalizedLang }) },
  ).finally(() => {
    inflightChromeTranslationRequests.delete(key)
  })

  inflightChromeTranslationRequests.set(key, promise)
  return promise
}

export function translateReaderMetadata(
  bookId: string,
  lang: string,
): Promise<{ title: string; author: string | null; chapterTitles: { id: string; title: string }[] }> {
  const normalizedLang = lang.toUpperCase()
  const key = `reader_metadata::${bookId}::${normalizedLang}`
  const inflight = inflightChromeTranslationRequests.get(key)
  if (inflight) {
    return inflight as Promise<{ title: string; author: string | null; chapterTitles: { id: string; title: string }[] }>
  }

  const promise = request<{ title: string; author: string | null; chapterTitles: { id: string; title: string }[] }>(
    `/api/books/${bookId}/reader-metadata/translate`,
    { method: 'POST', body: JSON.stringify({ lang: normalizedLang }) },
  ).finally(() => {
    inflightChromeTranslationRequests.delete(key)
  })

  inflightChromeTranslationRequests.set(key, promise)
  return promise
}

export function fetchContent(chapterId: string, lang?: string, signal?: AbortSignal): Promise<ContentBlock[]> {
  const params = lang ? `?lang=${encodeURIComponent(lang.toUpperCase())}` : ''
  return request<ContentBlock[]>(`/api/chapters/${chapterId}/content${params}`, { signal }).then((blocks) =>
    blocks.map(normalizeContentBlock),
  )
}

export type BatchContentBlock = ContentBlock & { chapter_id: string }

export async function fetchBlockBatch(
  blockId: string,
  batchSize: number,
  lang?: string | null,
  signal?: AbortSignal,
): Promise<BatchContentBlock[]> {
  const params = new URLSearchParams({ block_id: blockId, batch_size: String(batchSize) })
  if (lang) params.set('lang', lang.toUpperCase())
  const blocks = await request<BatchContentBlock[]>(`/api/chapters?${params}`, { signal })
  return blocks.map((b) => ({ ...normalizeContentBlock(b), chapter_id: b.chapter_id }))
}

export function translateBlocks(
  chapterId: string,
  lang: string,
  blockIds: string[],
  signal?: AbortSignal,
): Promise<ContentBlock[]> {
  return request<ContentBlock[]>(`/api/chapters/${chapterId}/translate`, {
    method: 'POST',
    body: JSON.stringify({ lang: lang.toUpperCase(), blockIds }),
    signal,
  })
}

/**
 * Stream block translations one-by-one as they resolve on the server.
 * Calls onBlock for each block result as it arrives (NDJSON stream).
 * Calls onDone when translation is complete with summary metrics.
 * Falls back to parsing a plain JSON array if the server does not stream.
 */
export async function translateBlocksStreaming(
  chapterId: string,
  lang: string,
  blockIds: string[],
  anchorBlockId: string | null,
  direction: 'up' | 'down',
  onBlock: (result: TranslatedBlockResult) => void,
  signal?: AbortSignal,
  onDone?: (event: TranslateDoneEvent) => void,
): Promise<void> {
  const startTime = performance.now()
  const path = `/api/chapters/${chapterId}/translate`
  let firstBlockMs: number | null = null
  let blocksReceived = 0
  let cacheHits = 0
  let cacheMisses = 0
  let statusCode: number | undefined

  const emitClientSummary = (success: boolean, error?: string) => {
    const durationMs = performance.now() - startTime
    trackApiRequest(path, 'POST', durationMs, success, statusCode, { stream: true })
    trackTranslateStreamClient({
      chapter_id: chapterId,
      language: lang.toUpperCase(),
      blocks_requested: blockIds.length,
      blocks_received: blocksReceived,
      cache_hits: cacheHits,
      cache_misses: cacheMisses,
      duration_ms: durationMs,
      first_block_ms: firstBlockMs,
      success,
      error,
    })
  }

  const wrappedOnBlock = (result: TranslatedBlockResult) => {
    if (firstBlockMs === null) firstBlockMs = performance.now() - startTime
    blocksReceived += 1
    if (result.cache === 'hit') cacheHits += 1
    else if (result.cache === 'miss') cacheMisses += 1
    onBlock(result)
  }

  try {
    const res = await fetch(`${API_URL}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(hasExplicitAnalyticsOptOut() ? { 'X-Product-Analytics': 'denied' } : {}),
      },
      body: JSON.stringify({ lang: lang.toUpperCase(), blockIds, anchorBlockId, direction }),
      signal,
    })
    statusCode = res.status

    if (!res.ok) {
      const errBody = await res.json().catch((): unknown => ({}))
      const message =
        typeof errBody === 'object' &&
        errBody !== null &&
        'message' in errBody &&
        typeof errBody.message === 'string'
          ? errBody.message
          : `Request failed: ${res.status}`
      throw new Error(message)
    }

    if (!res.body) throw new Error('No response body')

    const contentType = res.headers.get('content-type') ?? ''

    if (contentType.includes('ndjson')) {
      // Parse NDJSON line-by-line as data arrives
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? '' // keep incomplete last line
          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed) continue
            try {
              const message = JSON.parse(trimmed) as TranslateStreamMessage
              if ('event' in message && message.event === 'translate_done') {
                // This is the final summary event
                if (onDone) onDone(message)
              } else {
                // This is a block translation result
                wrappedOnBlock(message as TranslatedBlockResult)
              }
            } catch {
              // skip malformed lines
            }
          }
        }
        // Handle any remaining buffered content
        if (buffer.trim()) {
          try {
            const message = JSON.parse(buffer.trim()) as TranslateStreamMessage
            if ('event' in message && message.event === 'translate_done') {
              if (onDone) onDone(message)
            } else {
              wrappedOnBlock(message as TranslatedBlockResult)
            }
          } catch { /* ignore */ }
        }
      } finally {
        reader.releaseLock()
      }
    } else {
      // Fallback: plain JSON array (older server version)
      const data = await res.json() as ContentBlock[]
      for (const block of data) {
        let translatedText = ''
        if ('text' in block && typeof block.text === 'string') translatedText = block.text
        else if ('items' in block && Array.isArray(block.items)) translatedText = block.items.join('\n')
        wrappedOnBlock({ blockId: block.id, status: 'ok', cache: 'miss', translatedText })
      }
    }

    emitClientSummary(true)
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError'
    // Aborts are normal (user navigated away) — skip tracking to avoid skew.
    if (!isAbort) {
      emitClientSummary(false, error instanceof Error ? error.message : String(error))
    }
    throw error
  }
}

export function fetchBlockTexts(chapterId: string, lang: string, blockIds: string[], signal?: AbortSignal): Promise<FetchBlockTextsResponse> {
  return request<FetchBlockTextsResponse>(`/api/chapters/${chapterId}/blocks/text`, {
    method: 'POST',
    signal,
    body: JSON.stringify({ lang: lang.toUpperCase(), blockIds }),
  })
}

export function updateBookLanguage(bookId: string, lang: string): Promise<ApiBook> {
  return request<ApiBook>(`/api/books/${bookId}/language`, {
    method: 'PATCH',
    body: JSON.stringify({ selected_language: lang.toUpperCase() }),
  })
}

export function hasPendingReadingPosition(bookId: string, scopeKey = 'guest'): boolean {
  return positionWriter.pending(positionKey(scopeKey, bookId))
}

export async function fetchReadingPosition(bookId: string, signal?: AbortSignal, scopeKey = 'guest'): Promise<ReadingPosition> {
  const cacheKey = positionKey(scopeKey, bookId)
  // A new Reader lifetime must not restore the position preceding our own queued PUT.
  while (positionWriter.pending(cacheKey)) await positionWriter.wait(cacheKey)
  signal?.throwIfAborted()
  // Check cache first
  const cached = positionCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data
  }
  const version = nextPositionVersion(cacheKey)
  const generation = positionGeneration
  return request<ReadingPosition>(`/api/books/${bookId}/reading-position`, {
    signal, headers: scopeKey === 'guest' ? undefined : { 'X-Reading-User': scopeKey },
  })
    .then((data) => {
      if (positionVersions.get(cacheKey) === version && positionGeneration === generation) {
        positionCache.set(cacheKey, { data, expiresAt: Date.now() + POSITION_CACHE_TTL_MS })
      }
      return data
    })
}

export function saveReadingPosition(
  bookId: string,
  data: SaveReadingPositionRequest,
  scopeKey = 'guest'
): Promise<SaveReadingPositionResponse> {
  const cacheKey = positionKey(scopeKey, bookId)
  const version = nextPositionVersion(cacheKey)
  const generation = positionGeneration
  // Capture credentials when the intent is queued, not after a possible account switch.
  const token = getBrowserAccessToken()
  const share = getShareToken()
  // Invalidate position cache so next fetchReadingPosition gets fresh data
  positionCache.delete(cacheKey)
  return positionWriter.enqueue(cacheKey, data, async payload => {
    const capturedToken = await token
    if (typeof window !== 'undefined' && scopeKey !== 'guest' && !capturedToken) throw new Error('Reading session is unavailable')
    if (typeof window !== 'undefined' && capturedToken && /^[0-9a-f-]{36}$/i.test(scopeKey)) {
      let owner: unknown
      try { owner = JSON.parse(atob(capturedToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub } catch { /* fail closed */ }
      if (owner !== scopeKey) throw new Error('Reading session changed')
    }
    return request<SaveReadingPositionResponse>(`/api/books/${bookId}/reading-position`, {
      method: 'PUT', headers: {
        Authorization: capturedToken ? `Bearer ${capturedToken}` : '',
        ...(scopeKey === 'guest' ? {} : { 'X-Reading-User': scopeKey }),
      },
      body: JSON.stringify(payload),
    }, share)
  }).then((response) => {
    // Update cache with the returned position so the next GET is already fresh
    if (response.persisted && response.chapter_id && positionVersions.get(cacheKey) === version && positionGeneration === generation) {
      positionCache.set(cacheKey, {
        data: {
          book_id: bookId,
          chapter_id: response.chapter_id,
          block_id: response.block_id ?? null,
          block_position: response.block_position ?? null,
          sentence_index: data.sentence_index ?? null,
          total_blocks: response.total_blocks ?? null,
          lang: data.lang ?? null,
          updated_at: response.updated_at ?? null,
        },
        expiresAt: Date.now() + POSITION_CACHE_TTL_MS,
      })
    }
    // stale_client: server rejected our write because it has a newer position.
    // Cache is already invalidated (deleted before the PUT). The next
    // fetchReadingPosition will do a real GET and get the authoritative position.
    return response
  })
}

export interface SyncStatusResponse {
  account_version: string | null
  scopes: {
    library: string | null
    progress: string | null
    settings: string | null
  }
}

export function fetchSyncStatus(): Promise<SyncStatusResponse> {
  return request<SyncStatusResponse>('/api/sync/status')
}

export type UploadBookResponse =
  | { jobId: string; bookId: string }
  | (ApiBook & { chapter_count?: number })
  | { id: string; chapter_count?: number }

export interface SignedUrlResponse {
  signedUrl: string
  token: string
  path: string
}

/**
 * Response from POST /api/books/process.
 * - Queue mode (REDIS_URL set): `{ jobId, bookId }` — poll getJobStatus(jobId).
 * - Sync fallback (no Redis): `{ id, chapter_count }` — book is ready immediately.
 */
export type ProcessBookResponse =
  | { jobId: string; bookId: string }
  | { id: string; chapter_count?: number; book?: UploadBookSnapshot | null; order_confirmed?: boolean }

/** Get a signed URL for direct upload to Supabase Storage */
export function getSignedUploadUrl(bucket: string, path: string, signal?: AbortSignal): Promise<SignedUrlResponse> {
  return request<SignedUrlResponse>('/api/storage/signed-url', {
    method: 'POST',
    body: JSON.stringify({ bucket, path }),
    signal,
  })
}

/** Upload file directly to Supabase Storage using signed URL */
export async function uploadToStorage(signedUrl: string, file: File, contentType: string, signal?: AbortSignal): Promise<void> {
  const startTime = performance.now()
  let statusCode: number | undefined
  try {
    const res = await fetch(signedUrl, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: file,
      signal,
    })
    statusCode = res.status
    if (!res.ok) {
      const errorText = await res.text()
      throw new ApiRequestError(`Storage upload failed: ${errorText}`, res.status)
    }
    trackApiRequest('/storage/upload', 'PUT', performance.now() - startTime, true, statusCode, {
      file_size_kb: Math.round(file.size / 1024),
    })
  } catch (error) {
    trackApiRequest('/storage/upload', 'PUT', performance.now() - startTime, false, statusCode, {
      file_size_kb: Math.round(file.size / 1024),
    })
    throw error
  }
}

/** Process an already-uploaded EPUB file */
export function processBook(filePath: string, fileName: string, fileSize: number, signal?: AbortSignal, retryBookId?: string, studioOptions?: { projectId?: string; studio?: boolean }): Promise<ProcessBookResponse> {
  return request<ProcessBookResponse>('/api/books/process', {
    method: 'POST',
    body: JSON.stringify({ file_path: filePath, file_name: fileName, file_size: fileSize, ...(retryBookId ? { retry_book_id: retryBookId } : {}), ...(studioOptions?.studio && { studio: true }), ...(studioOptions?.projectId && { project_id: studioOptions.projectId }) }),
    signal,
  })
}

/** @deprecated Use getSignedUploadUrl + uploadToStorage + processBook instead */
export function uploadBook(formData: FormData): Promise<UploadBookResponse> {
  return request<UploadBookResponse>('/api/books/upload', {
    method: 'POST',
    body: formData,
  })
}

export type JobState = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed'

export type UploadBookSnapshot = Omit<import('./catalogTypes').CatalogItem, 'title'> & { title: string | null }

export interface JobStatus {
  state: JobState
  progress: number
  result?: { bookId: string; title: string; author: string | null; chapterCount: number }
  failReason?: string
  book?: UploadBookSnapshot | null
  order_confirmed?: boolean
}

export function getJobStatus(jobId: string, signal?: AbortSignal): Promise<JobStatus> {
  return request<JobStatus>(`/api/jobs/${encodeURIComponent(jobId)}`, { signal, cache: 'no-store' })
}

export type UploadIssue = 'status_unknown' | 'job_not_found' | 'upload_unconfirmed' | 'auth_required' | 'forbidden' | 'order_unconfirmed' | 'upload_rejected'
export type BookJobErrorKind = 'processing_failed' | 'status_unknown' | 'job_not_found' | 'auth_required' | 'forbidden'

export class BookJobError extends Error {
  constructor(readonly kind: BookJobErrorKind, message: string, readonly jobId: string, readonly book?: UploadBookSnapshot) {
    super(message)
    this.name = 'BookJobError'
  }
}

export interface BookJobResult {
  bookId: string
  chapterCount: number
  book?: UploadBookSnapshot
  /** Content readiness and shelf ordering are independent acknowledgements. */
  orderConfirmed: boolean
}

const JOB_STATUS_REQUEST_TIMEOUT_MS = 30_000

/** Poll until the job reaches a terminal state; bound each status request independently. */
export async function waitForBookJob(
  jobId: string,
  signal?: AbortSignal,
  onProgress?: (pct: number) => void,
  onBook?: (book: UploadBookSnapshot) => void,
): Promise<BookJobResult> {
  const controller = new AbortController()
  const abort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  let interval: ReturnType<typeof setTimeout> | undefined
  let statusRequestTimedOut = false
  let latestBook: UploadBookSnapshot | undefined
  const readyResult = (): BookJobResult | undefined => latestBook?.processing_status === 'ready' && typeof latestBook.id === 'string' && latestBook.id.trim()
    ? { bookId: latestBook.id, chapterCount: 0, book: latestBook, orderConfirmed: false } : undefined
  const interrupted = <T,>(operation: Promise<T>, abortSignal = controller.signal): Promise<T> => new Promise((resolve, reject) => {
    const stopped = () => { cleanup(); reject(abortSignal.reason) }
    const cleanup = () => abortSignal.removeEventListener('abort', stopped)
    abortSignal.addEventListener('abort', stopped, { once: true })
    if (abortSignal.aborted) stopped()
    operation.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
  try {
    while (true) {
      controller.signal.throwIfAborted()
      const requestController = new AbortController()
      const abortRequest = () => requestController.abort(controller.signal.reason)
      controller.signal.addEventListener('abort', abortRequest, { once: true })
      const requestTimeout = setTimeout(
        () => {
          statusRequestTimedOut = true
          requestController.abort(new Error('Job status request timed out'))
        },
        JOB_STATUS_REQUEST_TIMEOUT_MS,
      )
      let status: JobStatus
      try {
        status = await interrupted(getJobStatus(jobId, requestController.signal), requestController.signal)
      } finally {
        clearTimeout(requestTimeout)
        controller.signal.removeEventListener('abort', abortRequest)
      }
      controller.signal.throwIfAborted()
      if (status.book) { latestBook = status.book; onBook?.(status.book) }
      if (typeof status.progress === 'number' && Number.isFinite(status.progress)) {
        onProgress?.(Math.min(100, Math.max(0, Math.round(status.progress))))
      }
      if (status.state === 'completed') {
        if (!status.result || typeof status.result.bookId !== 'string' || !status.result.bookId.trim()) {
          const ready = readyResult()
          if (ready) return { ...ready, orderConfirmed: status.order_confirmed === true }
          throw new BookJobError('status_unknown', 'Book processing returned an invalid result. Refresh your library to check the upload.', jobId, latestBook)
        }
        return { bookId: status.result.bookId, chapterCount: status.result.chapterCount ?? 0, orderConfirmed: status.order_confirmed !== false, ...(latestBook?.id === status.result.bookId ? { book: latestBook } : {}) }
      }
      if (status.state === 'failed') {
        const ready = readyResult()
        if (ready) return { ...ready, orderConfirmed: status.order_confirmed === true }
        throw new BookJobError('processing_failed', status.failReason || 'Book processing failed', jobId, latestBook)
      }
      await interrupted(new Promise<void>(resolve => { interval = setTimeout(resolve, 2000) }))
    }
  } catch (error) {
    // Navigation/account cancellation is not a user-visible failed upload.
    if (signal?.aborted) throw signal.reason
    if (error instanceof BookJobError) throw error
    const status = error instanceof ApiRequestError ? error.status : undefined
    const kind: BookJobErrorKind = status === 401 ? 'auth_required' : status === 403 ? 'forbidden' : status === 404 ? 'job_not_found' : 'status_unknown'
    const ready = readyResult()
    if (ready && kind === 'status_unknown') return ready
    const message = kind === 'auth_required' ? 'Sign in to check this upload.'
      : kind === 'forbidden' ? 'You do not have access to check this upload.'
      : kind === 'job_not_found' ? 'This upload could not be confirmed. Refresh your library before uploading again.'
      : statusRequestTimedOut ? 'Checking job status timed out. Check status to continue.'
      : 'Could not check whether the book is ready. Check status to continue.'
    throw new BookJobError(kind, message, jobId, latestBook)
  } finally {
    clearTimeout(interval)
    signal?.removeEventListener('abort', abort)
  }
}

export interface TranslationLimitResponse {
  allowed: boolean
  count: number
  /** Per-period book cap; null when unlimited (alpha / Pro). */
  limit?: number | null
  /** ISO timestamp the current rolling period ends. */
  periodEndsAt?: string | null
}

export function checkTranslationLimit(excludeBookId: string): Promise<TranslationLimitResponse> {
  return request<TranslationLimitResponse>(
    `/api/translation-limit?exclude_book_id=${encodeURIComponent(excludeBookId)}`
  )
}

/**
 * Current rolling-period usage for the signed-in user (no book excluded):
 * `{ count, limit, periodEndsAt }`. Used by Settings to show "X of N · resets …".
 */
export function getTranslationUsage(): Promise<TranslationLimitResponse> {
  return request<TranslationLimitResponse>('/api/translation-limit')
}

export function joinWaitlist(email: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>('/api/waitlist', {
    method: 'POST',
    body: JSON.stringify({ email }),
  })
}

export function joinAlpha(token: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>('/api/alpha/join', {
    method: 'POST',
    body: JSON.stringify({ token }),
  })
}

// ── Pro subscription (LemonSqueezy) ──────────────────────────────────────────

export interface SubscriptionResponse {
  tier: 'premium' | 'pro' | null
  status: string | null
  renewsAt: string | null
  endsAt: string | null
  /** True only for an active unlimited Pro plan (Premium is paid but capped). */
  isPro: boolean
  /** Per-period book cap for the current plan; null when unlimited. */
  limit?: number | null
  /** Length of the rolling period in days. */
  periodDays?: number
}

export function getSubscription(): Promise<SubscriptionResponse> {
  return request<SubscriptionResponse>('/api/subscription')
}

/** Start a Pro checkout; returns the LemonSqueezy hosted checkout URL to redirect to. */
export function createCheckout(redirectUrl?: string): Promise<{ url: string }> {
  return request<{ url: string }>('/api/billing/checkout', {
    method: 'POST',
    body: JSON.stringify({ redirectUrl }),
  })
}

/** Get the LemonSqueezy Customer Portal URL (cancel / update card / invoices). */
export function getBillingPortal(): Promise<{ url: string }> {
  return request<{ url: string }>('/api/billing/portal')
}

/**
 * Reconcile the subscription with LemonSqueezy right after checkout, closing the
 * gap between the redirect back and the (async) webhook. Returns the fresh snapshot.
 */
export function reconcileSubscription(): Promise<SubscriptionResponse> {
  return request<SubscriptionResponse>('/api/billing/reconcile', { method: 'POST' })
}

// ── Admin: translation model-comparison playground ───────────────────────────

export interface PlaygroundJudgeVerdict {
  adequacy: number
  fluency: number
  style: number
  dialogue?: number
  overall: number
  summary: string
  errors: Array<{
    category: string
    severity: 'minor' | 'major' | 'critical'
    span?: string
    explanation?: string
    suggestion?: string
    block?: number
  }>
}

export interface PlaygroundResult {
  model: string
  actualModel?: string
  /** Index of the prompt variant this result was produced with. */
  variantIndex?: number
  variantLabel?: string
  ok: boolean
  translatedText?: string
  latencyMs?: number
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  verdict?: PlaygroundJudgeVerdict | null
  mqmPenalty?: number | null
  mqmPer1k?: number | null
  judgeCostUsd?: number | null
  judgeError?: string | null
  error?: string
}

export interface PlaygroundVariantMeta {
  index: number
  label: string
  /** false → this variant used the production default prompt. */
  customized: boolean
}

/**
 * Which pipeline stage the playground exercises:
 *   - 'translate' — the non-fiction reader translate prompt (judgeable).
 *   - 'glossary'  — the fiction glossary / style-bible generation prompt.
 *   - 'revision'  — the fiction stylistic-revision prompt.
 */
export type PlaygroundMode = 'translate' | 'glossary' | 'revision'

export interface PlaygroundResponse {
  mode?: PlaygroundMode
  targetLanguage: string
  sourceLanguage: string | null
  judged: boolean
  judgeModel: string | null
  referenceUsed: boolean
  variants?: PlaygroundVariantMeta[]
  results: PlaygroundResult[]
}

/** One editable system-prompt variant. Blank template → production default. */
export interface PlaygroundPromptVariant {
  label?: string
  template?: string
}

export interface PlaygroundRequest {
  mode?: PlaygroundMode
  sourceText: string
  targetLanguage: string
  sourceLanguage?: string
  models: string[]
  promptVariants?: PlaygroundPromptVariant[]
  // translate mode
  judge?: boolean
  judgeModel?: string
  reference?: string
  // glossary mode — merged glossary JSON so far ('{}' on the first chapter)
  existingGlossary?: string
  // revision mode
  draftText?: string
  glossary?: string
  precedingContext?: string
  followingContext?: string
  /** Blocks per Pass-2 call (1..100); omit → production default (12). */
  batchSize?: number
}

export function runTranslationPlayground(payload: PlaygroundRequest): Promise<PlaygroundResponse> {
  return request<PlaygroundResponse>('/api/admin/translation-playground', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

// ── Translation Quality (admin, v2 block-level) ───────────────────────────────
// Mirrors server/utils/translation-qa-blocks.ts. See docs/tasks/translation-quality-tool.md § v2.

export type QaTargetLang = 'EN' | 'FR' | 'ES' | 'RU'
export type QaSeverity = 'error' | 'review'
export type QaGroup = 'text' | 'names' | 'style'
export type QaCheckId =
  | 'untranslated' | 'source_script' | 'model_artifact' | 'markdown_leak'
  | 'length_outlier' | 'chapter_title_untranslated'
  | 'missing_name' | 'name_form_not_in_glossary'
  | 'profanity_added' | 'translator_note' | 'number_missing'

export interface QaHighlight { side: 'source' | 'target'; start: number; end: number }

export interface QaIssue {
  key: string
  check: QaCheckId
  severity: QaSeverity
  group: QaGroup
  chapterIndex: number
  chapterId: string
  chapterTitle: string
  blockId: string
  position: number
  source: string
  target: string
  highlights: QaHighlight[]
  message: string
  expected?: string[]
  dismissal?: { status: 'accepted' | 'false_positive'; at: string }
}

export interface QaChapterSummary {
  index: number
  id: string
  title: string
  blocks: number
  srcWords: number
  tgtWords: number
  ratio: number
  errors: number
  review: number
}

export interface QaReportV2 {
  engine: 'v2-blocks'
  runId: string
  bookId: string
  srcLang: string
  tgtLang: string
  genre: 'fiction' | 'nonfiction'
  hasGlossary: boolean
  generatedAt: string
  verdict: 'ERRORS' | 'REVIEW' | 'CLEAN'
  summary: {
    errors: number
    review: number
    dismissed: number
    byCheck: Partial<Record<QaCheckId, number>>
    truncated: QaCheckId[]
  }
  previousRun?: { runId: string; generatedAt: string; errors: number; review: number }
  chapters: QaChapterSummary[]
  issues: QaIssue[]
  epub: { status?: 'checked' | 'unavailable'; blocking: string[]; warnings: string[] }
}

export interface QaRunSummaryRow {
  runId: string
  generatedAt: string
  engine: string
  summary: { errors?: number; review?: number; dismissed?: number; blocks?: number }
}

export function runTranslationQuality(payload: {
  bookId: string
  targetLang: QaTargetLang
  genre?: 'fiction' | 'nonfiction'
}): Promise<QaReportV2> {
  return request<QaReportV2>('/api/admin/translation-quality', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function dismissQualityIssues(payload: {
  bookId: string
  targetLang: QaTargetLang
  items: { blockId: string; issueKey: string; status: 'accepted' | 'false_positive' | null }[]
}): Promise<{ ok: boolean; upserted: number; cleared: number }> {
  return request('/api/admin/translation-quality/dismiss', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function listQualityRuns(bookId: string, targetLang: QaTargetLang, limit = 20): Promise<{ runs: QaRunSummaryRow[] }> {
  const params = new URLSearchParams({ bookId, targetLang, limit: String(limit) })
  return request<{ runs: QaRunSummaryRow[] }>(`/api/admin/translation-quality/runs?${params}`)
}

// ── LLM-judge of one fiction chapter (admin) ──────────────────────────────────
// Mirrors POST /api/admin/translation-quality/judge. See fiction-translation-judge.md.

export interface ChapterJudgeIssue {
  blockId: string | null
  position: number
  source: string
  target: string
  category: string
  severity: string
  span: string | null
  explanation: string | null
  suggestion: string | null
}

export interface ChapterJudgeResult {
  engine: 'llm-judge-fiction-v1'
  verdict: {
    adequacy: number
    fluency: number
    style: number
    dialogue?: number
    overall: number
    summary: string
    errors: Array<{ block?: number; category: string; severity: string; span?: string; explanation?: string; suggestion?: string }>
  }
  scores: { adequacy: number; fluency: number; style: number; dialogue: number | null; overall: number }
  mqmPenalty: number
  mqmPer1k: number
  costUsd: number
  model: string
  chapter: { id: string; index: number; title: string | null }
  issues: ChapterJudgeIssue[]
}

export function judgeChapterQuality(payload: {
  bookId: string
  targetLang: QaTargetLang
  chapterId: string
  judgeModel?: string
}): Promise<ChapterJudgeResult> {
  return request<ChapterJudgeResult>('/api/admin/translation-quality/judge', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export interface PlaygroundPromptTemplate {
  lang: string
  stage?: string
  template: string
}

/**
 * Fetch the production prompt template to seed the playground editor.
 * Pass a fiction `stage` ('glossary' | 'revision') to load that stage's prompt;
 * omit it for the non-fiction translate prompt for `lang`.
 */
export function fetchTranslationPrompt(
  lang: string,
  stage?: 'glossary' | 'revision',
): Promise<PlaygroundPromptTemplate> {
  const q = new URLSearchParams({ lang })
  if (stage) q.set('stage', stage)
  return request<PlaygroundPromptTemplate>(`/api/admin/translation-prompt?${q.toString()}`)
}

export interface PlaygroundModels {
  /** Text-generation Gemini ids the active provider exposes, newest-first. */
  models: string[]
  provider: 'vertex' | 'aistudio'
  location: string | null
  fetchedAt: number
  /** true when live discovery failed and a static list was returned. */
  fallback?: boolean
}

/** List the models available to compare in the playground (provider-discovered). */
export function fetchPlaygroundModels(): Promise<PlaygroundModels> {
  return request<PlaygroundModels>('/api/admin/models')
}

// ── Admin: fiction end-to-end flow playground ────────────────────────────────
// Runs the whole fiction pipeline (glossary → translate → revision) on one
// chapter passage per model, with custom prompts per stage.

export interface FictionFlowGlossaryStage {
  /** Model that ran this stage. */
  model?: string
  /** Raw glossary output from the model. */
  text: string
  /** Flattened glossary block injected into the later stages. */
  glossaryBlock: string
  /** Did the output parse as valid glossary JSON? */
  parsedOk: boolean
  /** Did the parsed glossary carry usable terms / named entities? */
  entriesUsed: boolean
  parseError: string | null
  latencyMs: number
  costUsd: number
  tokensIn: number
  tokensOut: number
}

export interface FictionFlowTranslateStage {
  /** Model that ran this stage. */
  model?: string
  /** Draft translation, blocks joined by blank lines. */
  draftText: string
  /** Raw numbered model output. */
  rawText: string
  blockCount: number
  parsedCount: number
  latencyMs: number
  costUsd: number
  tokensIn: number
  tokensOut: number
}

/** One block's draft→final pair from the revision stage, for the diff view. */
export interface FictionFlowRevisionBlock {
  source: string
  /** Pre-revision text (Pass-1 draft). */
  draft: string
  /** Post-revision text (falls back to the draft if that block wasn't revised). */
  final: string
  /** True when the revision actually changed this block. */
  changed: boolean
}

export interface FictionFlowRevisionStage {
  /** Model that ran this stage. */
  model?: string
  /** Final polished translation, blocks joined by blank lines. */
  finalText: string
  rawText: string
  parsedCount: number
  /** Number of Pass-2 batches the chapter was split into. */
  batchCount?: number
  /** Aligned per-block draft/final pairs (index i ↔ source block i). */
  blocks: FictionFlowRevisionBlock[]
  /** How many blocks the revision changed. */
  changedCount: number
  latencyMs: number
  costUsd: number
  tokensIn: number
  tokensOut: number
}

export interface FictionFlowJudgeStage {
  model?: string
  verdict?: PlaygroundJudgeVerdict
  mqmPenalty?: number
  mqmPer1k?: number
  costUsd?: number
  error?: string
}

export type FictionReaderSeverity = 'blocks' | 'noticeable' | 'minor'

/** One stumbling point the reader-check stage reported. */
export interface FictionReaderProblem {
  quote: string
  problem: string
  severity: FictionReaderSeverity
}

export interface FictionFlowReaderCheckStage {
  model?: string
  rawText: string
  problems: FictionReaderProblem[]
  problemCount: number
  parsedOk: boolean
  parseError: string | null
  latencyMs: number
  costUsd: number
  tokensIn: number
  tokensOut: number
}

/** One reader-reported place after the correction stage tried to fix it. */
export interface FictionCorrectionItem {
  quote: string
  problem: string
  severity: FictionReaderSeverity
  matched: boolean
  matchType: 'exact' | 'fuzzy' | 'none'
  blockIndex: number | null
  score?: number
  change: string | null
  before: string | null
  after: string | null
  changed: boolean
}

export interface FictionFlowCorrectionStage {
  model?: string
  /** Translation after all accepted point fixes. */
  finalText: string
  rawText: string
  items: FictionCorrectionItem[]
  matchedCount: number
  changedCount: number
  latencyMs: number
  costUsd: number
  tokensIn: number
  tokensOut: number
}

export interface FictionFlowResult {
  model: string
  actualModel?: string
  ok: boolean
  glossary?: FictionFlowGlossaryStage | null
  translate?: FictionFlowTranslateStage
  revision?: FictionFlowRevisionStage
  readerCheck?: FictionFlowReaderCheckStage | null
  correction?: FictionFlowCorrectionStage | null
  judge?: FictionFlowJudgeStage | null
  totalCostUsd?: number
  totalLatencyMs?: number
  error?: string
}

/** Per-stage sampling temperature (each in [0,2]); undefined → model default. */
export interface FictionFlowTemperatures {
  glossary?: number
  translate?: number
  revision?: number
  readerCheck?: number
  correction?: number
}

/**
 * Which pipeline stages run. Revision + reader check both need translate;
 * correction needs the reader check (it fixes the places it reports).
 */
export interface FictionFlowEnabled {
  glossary: boolean
  translate: boolean
  revision: boolean
  readerCheck: boolean
  correction: boolean
}

/** Model id chosen for each stage. */
export interface FictionFlowStageModels {
  glossary?: string
  translate?: string
  revision?: string
  readerCheck?: string
  correction?: string
}

export interface FictionFlowResponse {
  targetLanguage: string
  sourceLanguage: string
  useGlossary: boolean
  enabled?: FictionFlowEnabled
  stageModels?: FictionFlowStageModels
  temperatures?: FictionFlowTemperatures
  /** Blocks per Pass-2 call used for this run (default 12). */
  revisionBatchSize?: number
  blockCount: number
  results: FictionFlowResult[]
}

export interface FictionFlowRequest {
  sourceText: string
  targetLanguage: string
  sourceLanguage?: string
  /** Model id per stage (required for each enabled stage). */
  stageModels: FictionFlowStageModels
  /** Which stages run (default: all on). */
  enabled?: FictionFlowEnabled
  existingGlossary?: string
  prompts?: {
    glossary?: string
    translate?: string
    revision?: string
    readerCheck?: string
    correction?: string
  }
  temperatures?: FictionFlowTemperatures
  /** Blocks per Pass-2 call (1..100); omit → production default (12). */
  revisionBatchSize?: number
  /** LLM-judge the final (revised, or draft) text. */
  judge?: boolean
  judgeModel?: string
}

export type FictionFlowStage = 'glossary' | 'translate' | 'revision' | 'readerCheck' | 'correction' | 'judge'

/** NDJSON progress events streamed by the fiction-flow-playground endpoint. */
export type FictionFlowEvent =
  | {
      type: 'start'
      totalModels: number
      /** Number of stages this run executes (drives the progress bar). */
      stagesPerModel: number
      blockCount: number
      targetLanguage: string
      sourceLanguage: string
      useGlossary: boolean
      enabled?: FictionFlowEnabled
      stageModels?: FictionFlowStageModels
      revisionBatchSize?: number
    }
  | { type: 'stage'; stage: FictionFlowStage }
  | { type: 'model'; result: FictionFlowResult }
  | ({ type: 'done' } & FictionFlowResponse)
  | { type: 'error'; error: string }

/**
 * Run the whole fiction flow (glossary → translate → revision) per model and
 * stream per-stage progress. Invokes `onEvent` for each NDJSON line and resolves
 * with the final aggregated response (from the `done` event). Admin only.
 */
export async function runFictionFlowPlaygroundStream(
  payload: FictionFlowRequest,
  onEvent: (ev: FictionFlowEvent) => void,
  signal?: AbortSignal,
): Promise<FictionFlowResponse> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const res = await fetch(`${API_URL}/api/admin/fiction-flow-playground`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Flow failed to start: ${res.status}`)
  }
  if (!res.body) throw new Error('No response body')

  let final: FictionFlowResponse | null = null
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const processLine = (raw: string) => {
    const t = raw.trim()
    if (!t) return
    let ev: FictionFlowEvent
    try {
      ev = JSON.parse(t) as FictionFlowEvent
    } catch {
      return // ignore partial line
    }
    if (ev.type === 'done') {
      final = {
        targetLanguage: ev.targetLanguage,
        sourceLanguage: ev.sourceLanguage,
        useGlossary: ev.useGlossary,
        enabled: ev.enabled,
        stageModels: ev.stageModels,
        blockCount: ev.blockCount,
        results: ev.results,
      }
    }
    onEvent(ev)
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) processLine(line)
  }
  if (buffer.trim()) processLine(buffer)

  if (!final) throw new Error('Flow ended without a result')
  return final
}

export interface FictionFlowPrompts {
  lang: string
  sourceLang: string
  useGlossary: boolean
  /** False when the (sourceLang → lang) direction has no built-in prompt set. */
  supported: boolean
  supportedDirections: string[]
  glossary: string
  translate: string
  revision: string
  readerCheck: string
  correction: string
}

/**
 * Seed the flow editors from the EXACT production prompts for a (sourceLang → lang)
 * direction — the same files + DB overrides the live pipeline runs from. Read-only:
 * editing a seeded prompt in the playground never writes back to prod.
 */
export function fetchFictionFlowPrompts(
  lang: string,
  sourceLang: string,
  useGlossary = true,
): Promise<FictionFlowPrompts> {
  const q = new URLSearchParams({ lang, sourceLang, glossary: useGlossary ? '1' : '0' })
  return request<FictionFlowPrompts>(`/api/admin/fiction-flow-prompts?${q.toString()}`)
}

export interface GeneratedFictionPrompt {
  stage: 'glossary' | 'translate' | 'revision'
  targetLanguage: string
  referenceLang: string
  model: string
  prompt: string
}

/**
 * Auto-draft a fiction prompt for a target language that has no built-in prompt
 * (e.g. RU), by LLM-adapting an existing-language prompt. Powers the flow
 * playground's per-stage "Generate" button.
 */
export function generateFictionFlowPrompt(payload: {
  stage: 'glossary' | 'translate' | 'revision'
  targetLanguage: string
  useGlossary?: boolean
  referenceLang?: string
  model?: string
}): Promise<GeneratedFictionPrompt> {
  return request<GeneratedFictionPrompt>('/api/admin/generate-fiction-prompt', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

// ── Admin: translation cost lab ──────────────────────────────────────────────

export const COST_LAB_LANGS = ['EN', 'FR', 'ES', 'RU'] as const
export type CostLabLang = (typeof COST_LAB_LANGS)[number]

/**
 * Publishing "author's sheet" (авторский лист): 40 000 source characters with spaces
 * for prose. Mirrors AUTHOR_SHEET_CHARS in the backend translation-cost.ts. Rates
 * per а.л. let translation cost be compared with a human translator's fee.
 */
export const AUTHOR_SHEET_CHARS = 40_000

/**
 * A measured, real first-time translation cost run — one row of
 * `book_translation_cost_runs`. Mirrors `DbBookTranslationCostRun` in the
 * backend `types/index.ts`. `cost_per_block` / `cost_per_1k_source_chars` are
 * DB-generated (present on reads only).
 */
export interface DbBookTranslationCostRun {
  id: string
  run_id: string
  created_at: string
  book_id: string | null
  book_title: string | null
  source_language: string | null
  target_lang: string
  model: string
  known_pricing: boolean
  surface: string | null
  cost_model: string
  chapters_total: number | null
  chapters_translated: number | null
  blocks_translated: number
  total_source_chars: number
  avg_block_chars: number | null
  median_block_chars: number | null
  request_size: number | null
  blocks_per_call: number | null
  context_blocks: number | null
  llm_calls: number
  with_story: boolean
  tokens_in: number
  tokens_out: number
  cached_tokens_in: number
  thoughts_tokens: number
  cost_usd: number
  input_per_m: number | null
  output_per_m: number | null
  batch_errors: number
  duration_ms: number
  cost_per_block: number | null
  cost_per_1k_source_chars: number | null
  notes: string | null
}

/** Pure-math (no LLM) whole-book cost estimate — the pre-run projection. */
export interface BookTranslationEstimate {
  book: {
    id: string
    title: string
    sourceLanguage: string | null
    fileSizeBytes: number | null
    chapters: number
  }
  model: string
  pricing: { model: string; known: boolean; inputPerM: number | null; outputPerM: number | null }
  charsPerToken: number
  bookStats: {
    blockCount: number
    totalChars: number
    /** Book volume in author's sheets (totalChars / 40 000). */
    authorSheets: number
    medianBlockChars: number
    avgBlockChars: number
  }
  fromScratch: {
    llmCalls: number
    tokens: {
      rawContent: number
      promptOverhead: number
      contextResends: number
      fullInput: number
      estimatedOutput: number
    }
    cost: {
      inputUsd: number | null
      outputUsd: number | null
      totalUsd: number | null
      /** Formulaic estimate per author's sheet (totalUsd / authorSheets). Absent on per-language entries. */
      perAuthorSheetUsd?: number | null
    }
  }
  byLanguage: Array<{
    lang: string
    blocksRemaining: number
    blocksTranslated: number
    percentTranslated: number
    llmCalls: number
    tokens: BookTranslationEstimate['fromScratch']['tokens']
    cost: BookTranslationEstimate['fromScratch']['cost']
  }>
  notes: string
}

/**
 * Pure-math whole-book estimate for a book on a given model/lang (instant, no
 * LLM). `fromScratch` mirrors the real run (empty cache); use it for the pre-run
 * projection.
 */
export function fetchTranslationEstimate(
  bookId: string,
  opts: { model?: string; lang?: string; inputPrice?: number; outputPrice?: number } = {}
): Promise<BookTranslationEstimate> {
  const params = new URLSearchParams()
  if (opts.model) params.set('model', opts.model)
  if (opts.lang) params.set('lang', opts.lang)
  if (opts.inputPrice != null) params.set('input_price', String(opts.inputPrice))
  if (opts.outputPrice != null) params.set('output_price', String(opts.outputPrice))
  const qs = params.toString()
  return request<BookTranslationEstimate>(
    `/api/books/${bookId}/translation-estimate${qs ? `?${qs}` : ''}`
  )
}

export interface StartCostRunRequest {
  bookId: string
  model: string
  lang: CostLabLang
  requestSize?: number
}

export interface StartCostRunResponse {
  jobId: string
  runId: string
}

/** Enqueue a whole-book real-cost measurement (live LLM calls, cache bypassed). */
export function startCostRun(payload: StartCostRunRequest): Promise<StartCostRunResponse> {
  return request<StartCostRunResponse>('/api/admin/cost-runs', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export type CostRunState = 'waiting' | 'active' | 'completed' | 'failed'

export interface CostRunStatus {
  state: CostRunState
  /** 0–100 */
  progress: number
  batchesDone?: number
  batchesTotal?: number
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
  result?: DbBookTranslationCostRun
  failReason?: string
}

/** Poll a running cost measurement (mirror `/api/jobs/:id`, plus batch/cost). */
export function getCostRunStatus(jobId: string): Promise<CostRunStatus> {
  // Cache-bust: the shared GET cache (2s TTL) would otherwise stall progress polling.
  return request<CostRunStatus>(`/api/admin/cost-runs/status/${jobId}?_t=${Date.now()}`)
}

/** List measured cost runs, newest first. */
export function fetchCostRuns(
  opts: { bookId?: string; model?: string; limit?: number } = {}
): Promise<{ runs: DbBookTranslationCostRun[] }> {
  const params = new URLSearchParams()
  if (opts.bookId) params.set('bookId', opts.bookId)
  if (opts.model) params.set('model', opts.model)
  if (opts.limit != null) params.set('limit', String(opts.limit))
  const qs = params.toString()
  return request<{ runs: DbBookTranslationCostRun[] }>(`/api/admin/cost-runs${qs ? `?${qs}` : ''}`)
}

/**
 * A measured real cost rate per author's sheet (а.л.), aggregated from runs by
 * model × target language × source language. Volume-weighted; runs with errors or
 * unknown pricing are excluded. Mirrors `AuthorSheetRate` in the backend.
 */
export interface AuthorSheetRate {
  model: string
  targetLang: string
  sourceLanguage: string | null
  runs: number
  authorSheets: number
  costUsd: number
  ratePerSheetUsd: number | null
  reliable: boolean
}

/** Real $/author-sheet rates aggregated from measured runs, newest 2000 rows. */
export function fetchAuthorSheetRates(
  opts: { model?: string; lang?: string } = {}
): Promise<{ rates: AuthorSheetRate[] }> {
  const params = new URLSearchParams()
  if (opts.model) params.set('model', opts.model)
  if (opts.lang) params.set('lang', opts.lang)
  const qs = params.toString()
  return request<{ rates: AuthorSheetRate[] }>(
    `/api/admin/cost-runs/author-sheet-rates${qs ? `?${qs}` : ''}`
  )
}

// ── Book series (admin, full-flow-automatization) ───────────────────────────

export type SeriesListItem = {
  id: string
  name: string
  genre: string | null
  direction: string | null
  bookCount: number
  createdAt: string
}

export type SeriesVolumeTranslation = {
  language: string
  doneChapters: number
  errorChapters: number
  totalChapters: number
  percent: number
  state: 'complete' | 'partial' | 'pending'
  updatedAt: string
}

export type SeriesGlossaryStatus = {
  language: string
  status: 'pending' | 'building' | 'done' | 'error'
  chaptersDone: number
  chaptersTotal: number
  frozen: boolean
  updatedAt?: string
}

export type SeriesVolumeWarnings = {
  retries: number
  splitRetries: number
  flaggedBlocks: number
  llmCalls: number
  // M2.9a — post-translation check counters (optional: absent until the backend migration ships).
  translationFlagged?: number
  typoFixed?: number
  redoApplied?: number
}

export type SeriesLiveness = 'moving' | 'waiting_quota' | 'stalled' | null

export type SeriesVolume = {
  bookId: string
  title: string
  author: string | null
  volumeNumber: number | null
  processingStatus: 'pending' | 'processing' | 'ready' | 'error'
  sourceLanguage: string | null
  totalChapters: number
  translations: SeriesVolumeTranslation[]
  // Present once the orchestrator (M1.3) + observability (M1.6) backends ship.
  glossary?: SeriesGlossaryStatus[]
  warnings?: SeriesVolumeWarnings
  liveness?: SeriesLiveness
  lastProgressAt?: string | null
}

export type SeriesRecipe = {
  id: string
  name: string
  genre: string
  direction: string
  model: string
  units: 'us' | 'metric' | 'keep'
  seedGlossary: string
  prompts: { step0: string; translate: string }
}

export type SeriesGate = { waiting: number; rate429: number; pausedBuckets: number }

export type SeriesDetail = {
  id: string
  name: string
  genre: string | null
  direction: string | null
  createdAt: string
  recipe: SeriesRecipe | null
  gate?: SeriesGate
  volumes: SeriesVolume[]
}

export type SeriesUploadResult = {
  seriesId: string
  name: string
  genre: string | null
  books: Array<{ bookId: string; jobId: string | null; volumeNumber: number; fileName: string }>
  failures: Array<{ fileName: string; error: string }>
}

/** List all book series (admin). */
export async function listSeries(): Promise<SeriesListItem[]> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/series`, { headers, cache: 'no-store' })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to load series: ${res.status}`)
  }
  const data = (await res.json()) as { series?: SeriesListItem[] }
  return data.series ?? []
}

/** One series with volumes + per-volume translation progress (admin). */
export async function getSeries(seriesId: string): Promise<SeriesDetail> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/series/${seriesId}`, { headers, cache: 'no-store' })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to load series: ${res.status}`)
  }
  return res.json() as Promise<SeriesDetail>
}

export type SeriesRunResult = {
  seriesId: string
  recipe: string
  lang: string
  glossaryModel: string
  translateModel: string
  totalVolumes: number
  volumesNotReady: number[]
  enqueued: { jobId: string; step: string; bookId: string; volumeNumber: number }
}

export type SeriesRunOpts = { lang?: string; model?: string; glossaryModel?: string; translateModel?: string; fresh?: boolean }

/** Start the full-flow for a series (admin): enqueues step 0 for volume 1. */
export async function runSeries(seriesId: string, opts: SeriesRunOpts = {}): Promise<SeriesRunResult> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/series/${seriesId}/run`, {
    method: 'POST', headers, body: JSON.stringify(opts),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to start series: ${res.status}`)
  }
  return res.json() as Promise<SeriesRunResult>
}

/** Re-enqueue a stuck/stopped step for one volume (admin). */
export async function restartSeriesStep(
  seriesId: string, bookId: string, step: 'step0' | 'translate', opts: SeriesRunOpts = {},
): Promise<{ seriesId: string; enqueued: { jobId: string; step: string; bookId: string; volumeNumber: number; lang: string } }> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/series/${seriesId}/restart`, {
    method: 'POST', headers, body: JSON.stringify({ bookId, step, ...opts }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to restart step: ${res.status}`)
  }
  return res.json()
}

/**
 * Upload a ZIP archive of EPUB volumes as a new series (admin).
 *
 * Uploads the ZIP directly to Supabase Storage via a signed URL (bypassing the
 * serverless request-body cap — a series ZIP can be tens of MB), then calls
 * POST /api/series/process with just the storage path.
 */
export async function uploadSeriesZip(
  file: File,
  opts: { name?: string; genre?: string } = {},
  signal?: AbortSignal
): Promise<SeriesUploadResult> {
  const slug = (file.name.replace(/\.zip$/i, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'series').slice(0, 60)
  const uniqueSuffix = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}`
  const zipPath = `series-${slug}-${uniqueSuffix}.zip`

  const { signedUrl } = await getSignedUploadUrl('books', zipPath, signal)
  await uploadToStorage(signedUrl, file, 'application/zip', signal)

  return request<SeriesUploadResult>('/api/series/process', {
    method: 'POST',
    body: JSON.stringify({ zip_path: zipPath, file_name: file.name, name: opts.name, genre: opts.genre }),
    signal,
  })
}

// ── Attention queue (admin, M1.6b) ──────────────────────────────────────────

export type AttentionItem = {
  id: string
  bookId: string
  bookTitle: string
  seriesId: string | null
  seriesName: string | null
  language: string
  blockId: string | null
  step: string | null
  kind: string | null
  reason: string
  createdAt: string
}

/** List open attention-queue items (admin). */
export async function listAttention(limit = 100): Promise<AttentionItem[]> {
  const headers = new Headers()
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/admin/attention?limit=${limit}`, { headers, cache: 'no-store' })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to load attention queue: ${res.status}`)
  }
  const data = (await res.json()) as { items?: AttentionItem[] }
  return data.items ?? []
}

/** Resolve one attention item (admin). */
export async function resolveAttentionItem(id: string): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/admin/attention/resolve`, {
    method: 'POST', headers, body: JSON.stringify({ id }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Failed to resolve item: ${res.status}`)
  }
}

// ── Smart series glossary (admin, M1.7) ─────────────────────────────────────

export type GlossaryEdit = {
  kind: 'named_entity' | 'terminology'
  source: string
  target: string
  forms?: string[]
  note?: string
}

export type GlossaryEditVolumeResult = {
  bookId: string
  volumeNumber: number | null
  title: string
  updated?: boolean
  affectedBlocks?: number
  redone?: number
  applied?: number
  unchanged?: number
  failed?: number
  skipped?: string
}

export type GlossaryEditResult = {
  seriesId: string
  lang: string
  edits: number
  reason: string
  capped: boolean
  volumes: GlossaryEditVolumeResult[]
}

/**
 * Edit series glossary entries and re-translate the affected paragraphs across
 * every volume (admin). One edit = re-translate just the paragraphs with that
 * term; several edits apply together.
 */
export async function editSeriesGlossary(
  seriesId: string,
  edits: GlossaryEdit[],
  opts: { lang?: string; model?: string } = {},
): Promise<GlossaryEditResult> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = await getBrowserAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(`${API_URL}/api/series/${seriesId}/glossary-edit`, {
    method: 'POST', headers, body: JSON.stringify({ edits, ...opts }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { message?: string }))
    throw new Error(body.message || `Glossary edit failed: ${res.status}`)
  }
  return res.json() as Promise<GlossaryEditResult>
}
