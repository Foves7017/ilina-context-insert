/** Session resolution, message construction, and per-Session delivery ordering. */
import { HttpError } from './http.js'

/** Framing line used when the caller supplies no title. */
export const DEFAULT_PREFIX = '来自外部的上下文'

/**
 * Resolve the framing line shown above the injected body.
 *
 * The line identifies the injection to the model and doubles as the row
 * summary in the chat, so both readers see the same words. Brand attribution
 * lives in {@link SOURCE_KIND} instead, so a caller title is used verbatim.
 * @param {{ title?: string, frame: boolean }} input - caller title and the frame toggle.
 * @returns {string | undefined} the title, the default framing line, or none when framing is off.
 */
export function framingLine({ title, frame }) {
  if (title !== undefined) return title
  return frame ? DEFAULT_PREFIX : undefined
}

/**
 * Producer identity of every injected message.
 *
 * Any `kind` other than `'user'` renders through the chat's context-injection
 * row instead of a user bubble, and every consumer that grants user-level
 * authority (auto review's `user-instruction` role, session titles, turn
 * outlines) keys off `'user'` alone, so this value keeps the injection a fact.
 * The string is also the label the chat shows beside "context injection".
 */
export const SOURCE_KIND = 'ilina-http-content'

/** Bound on the one-line notice summary, matching the chat's own limit. */
export const SUMMARY_MAX_CHARS = 120

/**
 * Collapse free text into a bounded single-line summary.
 * @param {string} text - candidate summary text, possibly containing newlines.
 * @returns {string} one line of at most {@link SUMMARY_MAX_CHARS} characters.
 */
export function boundedSummary(text) {
  const line = text.split(/\r?\n/, 1)[0].trim()
  return line.length <= SUMMARY_MAX_CHARS ? line : `${line.slice(0, SUMMARY_MAX_CHARS - 1)}…`
}

/**
 * Build the model-facing user message carrying an external injection.
 *
 * The model still reads the framed body verbatim; the summary is what the
 * chat shows beside the collapsed "context injection" row, so it never adds
 * text the model did not receive.
 * @param {(input: object) => object} createUserMessage - dsh message factory.
 * @param {{ prefix?: string, text: string }} input - resolved framing line and body.
 * @returns {object} the user message handed to `agent.followup`.
 */
export function buildMessage(createUserMessage, { prefix, text }) {
  const body = prefix === undefined ? text : `${prefix}\n${text}`
  const summary = boundedSummary(prefix ?? text)
  return createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: summary.length > 0 ? summary : DEFAULT_PREFIX },
  })
}

/**
 * Resolve the live Agent for one explicit Session id.
 * Prefers the Web session controller (which resumes dormant Sessions and rejects
 * subagent-owned ones), then falls back to the live agent registry.
 * @param {{ get(name: string): unknown }} ctx - plugin context.
 * @param {string} sessionId - explicit target Session id.
 * @returns {Promise<object>} the Agent owning the Session.
 * @throws {HttpError} 404/409/500/503 with a stable code.
 */
export async function resolveTarget(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  const archived = registry?.archivedSessionIds
  if (Array.isArray(archived) && archived.includes(sessionId)) {
    throw new HttpError(409, 'session_archived', `session "${sessionId}" is archived`)
  }

  const controller = ctx.get('sessionController')
  if (controller !== undefined && controller !== null && typeof controller.resolveAgent === 'function') {
    let result
    try {
      result = await controller.resolveAgent(sessionId)
    } catch (error) {
      throw mapSessionError(error, sessionId)
    }
    if (result !== null && typeof result === 'object' && result.agent !== undefined && result.agent !== null) {
      return result.agent
    }
    if (result !== null && typeof result === 'object' && 'error' in result) {
      throw mapSessionError(result.error, sessionId)
    }
    throw new HttpError(500, 'internal', 'session resolution returned no agent')
  }

  const agents = ctx.get('agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  if (agent !== undefined && agent !== null) return agent
  throw new HttpError(503, 'unavailable', 'no session service is available')
}

/**
 * Map one session-resolution failure to the endpoint's status and code.
 * @param {unknown} error - RemoteError or generic failure.
 * @param {string} sessionId - Session being resolved.
 * @returns {HttpError} the mapped failure.
 */
function mapSessionError(error, sessionId) {
  const code = typeof error?.code === 'string' ? error.code : undefined
  const detail = typeof error?.message === 'string' ? error.message : 'unknown error'
  switch (code) {
    case 'session/not-found':
      return new HttpError(404, 'session_not_found', `session "${sessionId}" was not found`)
    case 'session/agent-busy':
      return new HttpError(409, 'session_busy', `session "${sessionId}" is owned by subagent routing`)
    case 'session/writer-held':
      return new HttpError(409, 'session_busy', `session "${sessionId}" is held by another writer`)
    default:
      return new HttpError(500, 'internal', `session resolution failed: ${detail}`)
  }
}

/** FIFO delivery chain per Session id. */
export class SessionQueue {
  /** @type {Map<string, Promise<void>>} */
  #tails = new Map()

  /**
   * Run one task after every earlier task for the same Session.
   * A task that waits past `timeoutMs` is cancelled before it runs.
   * @param {string} key - Session id.
   * @param {() => Promise<unknown>} task - delivery work.
   * @param {number} timeoutMs - queue wait limit; 0 disables the limit.
   * @returns {Promise<unknown>} the task result.
   */
  run(key, task, timeoutMs) {
    const previous = this.#tails.get(key) ?? Promise.resolve()
    let cancelled = false
    const started = previous.catch(() => undefined).then(() => {
      if (cancelled) throw new HttpError(503, 'unavailable', 'queued request expired')
      return task()
    })
    const tail = started.then(() => undefined, () => undefined)
    this.#tails.set(key, tail)
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key)
    })

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return started
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cancelled = true
        reject(new HttpError(503, 'unavailable', 'queued request timed out'))
      }, timeoutMs)
      started.then(
        (value) => { clearTimeout(timer); resolve(value) },
        (error) => { clearTimeout(timer); reject(error) },
      )
    })
  }
}
