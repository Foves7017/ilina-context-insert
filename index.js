/**
 * ilina-context-insert —— 在 dsh webServer 上开放一个 HTTP 端点，
 * 把外部文本作为用户消息 followup 到指定会话。
 *
 * 依赖：Web/桌面 profile 的 `webServer`。headless / sdk / acp 组合没有该服务，
 * 插件保持 PENDING，不提供端点，也不报错。
 */
import { randomUUID } from 'node:crypto'
import { HttpError, bearerMatches, isJsonContentType, readJsonBody, sendEmpty, sendJson } from './src/http.js'
import { SessionQueue, buildMessage, framingLine, resolveTarget } from './src/deliver.js'

/** Cordis 插件名。 */
export const name = 'ilina-context-insert'

/** webServer 是唯一必需的注入。 */
export const inject = ['webServer']

/** 配置默认值。 */
const DEFAULTS = {
  path: '/ilina/context/insert',
  tokenEnv: 'ILINA_CONTEXT_INSERT_TOKEN',
  maxBodyBytes: 1024 * 1024,
  maxTextChars: 65536,
  frame: true,
  queueTimeoutMs: 5000,
  wake: false,
}

/** 前缀行的最大长度。 */
const MAX_TITLE_CHARS = 200

/**
 * 合并并校验插件配置。
 * @param {Record<string, unknown> | undefined} input - loader 传入的 config。
 * @returns {typeof DEFAULTS} 解析后的配置。
 */
function resolveConfig(input) {
  const config = { ...DEFAULTS, ...(input ?? {}) }

  if (typeof config.path !== 'string' || !config.path.startsWith('/') || config.path === '/'
    || config.path.endsWith('/') || config.path.includes('?') || config.path.includes('#')) {
    throw new Error('ilina-context-insert: path must be an absolute non-root pathname without a trailing slash, query, or fragment')
  }
  if (typeof config.tokenEnv !== 'string' || config.tokenEnv.length === 0) {
    throw new Error('ilina-context-insert: tokenEnv must name an environment variable')
  }
  for (const field of ['maxBodyBytes', 'maxTextChars']) {
    if (!Number.isSafeInteger(config[field]) || config[field] <= 0) {
      throw new Error(`ilina-context-insert: ${field} must be a positive integer`)
    }
  }
  if (!Number.isSafeInteger(config.queueTimeoutMs) || config.queueTimeoutMs < 0) {
    throw new Error('ilina-context-insert: queueTimeoutMs must be a non-negative integer')
  }
  if (typeof config.frame !== 'boolean') {
    throw new Error('ilina-context-insert: frame must be a boolean')
  }
  if (typeof config.wake !== 'boolean') {
    throw new Error('ilina-context-insert: wake must be a boolean')
  }
  return config
}

/**
 * 读取一个可选字符串字段。
 * @param {unknown} value - 原始值。
 * @param {string} field - 字段名（用于错误信息）。
 * @param {number} maxChars - 最大字符数。
 * @returns {string | undefined} 去除首尾空白后为空的视为未提供。
 * @throws {HttpError} 400 类型/单行错误；413 超长。
 */
function optionalText(value, field, maxChars) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_request', `${field} must be a string when present`)
  }
  if (value.length > maxChars) {
    throw new HttpError(413, 'payload_too_large', `${field} exceeds ${String(maxChars)} characters`)
  }
  return value.trim().length === 0 ? undefined : value
}

/**
 * 校验并归一化请求体。
 * @param {Record<string, unknown>} body - 已解析的 JSON 对象。
 * @param {ReturnType<typeof resolveConfig>} config - 解析后的配置。
 * @returns {{ sessionId: string, title: string | undefined, text: string, wake: boolean | undefined }} 投递参数。
 * @throws {HttpError} 400 或 413。
 */
function validateRequest(body, config) {
  const rawSessionId = body.sessionId
  if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
    throw new HttpError(400, 'invalid_request', 'sessionId must be a non-empty string')
  }
  const sessionId = rawSessionId.trim()
  if (sessionId.length > 128 || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    throw new HttpError(400, 'invalid_request', 'sessionId is too long or contains control characters')
  }

  const title = optionalText(body.title, 'title', MAX_TITLE_CHARS)
  if (title !== undefined && /[\r\n]/.test(title)) {
    throw new HttpError(400, 'invalid_request', 'title must be a single line')
  }
  const text = optionalText(body.text, 'text', config.maxTextChars)
  if (text === undefined) {
    throw new HttpError(400, 'invalid_request', 'text is required')
  }
  const wake = body.wake
  if (wake !== undefined && typeof wake !== 'boolean') {
    throw new HttpError(400, 'invalid_request', 'wake must be a boolean when present')
  }
  return { sessionId, title, text, wake }
}

/** 缓存的 `createUserMessage` 工厂。 */
let messageFactory

/**
 * 写一条日志；日志实现异常不影响请求结果。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {'info' | 'warn' | 'error'} level - 日志级别。
 * @param {...unknown} args - 日志参数。
 * @returns {void}
 */
function log(ctx, level, ...args) {
  try {
    ctx.logger?.[level]?.(...args)
  } catch {
    // Logging must never change the request outcome.
  }
}

/**
 * 取 dsh 的 `createUserMessage`；模块不可解析时退回等价的最小实现。
 * @returns {Promise<(input: object) => object>} 消息工厂。
 */
async function loadMessageFactory() {
  if (messageFactory !== undefined) return messageFactory
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    messageFactory = typeof mod.createUserMessage === 'function' ? mod.createUserMessage : fallbackCreateUserMessage
  } catch {
    messageFactory = fallbackCreateUserMessage
  }
  return messageFactory
}

/**
 * 模块不可用时的最小消息构造：与 `createUserMessage` 的公开字段一致。
 * @param {object} input - content 与 source。
 * @returns {object} 冻结的 user 消息。
 */
function fallbackCreateUserMessage(input) {
  return Object.freeze({ ...input, id: randomUUID(), role: 'user' })
}

/**
 * 处理一次注入请求。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {ReturnType<typeof resolveConfig>} config - 解析后的配置。
 * @param {SessionQueue} queue - 会话投递队列。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {Promise<void>}
 */
async function handle(ctx, config, queue, req, res) {
  try {
    if (req.method !== 'POST') {
      req.resume()
      sendEmpty(res, 405, { allow: 'POST' })
      return
    }

    const expectedToken = process.env[config.tokenEnv]
    if (typeof expectedToken !== 'string' || expectedToken.length === 0) {
      req.resume()
      throw new HttpError(503, 'unavailable', `token environment variable ${config.tokenEnv} is not set`)
    }
    if (!bearerMatches(req.headers.authorization, expectedToken)) {
      req.resume()
      throw new HttpError(401, 'unauthorized', 'missing or invalid bearer token')
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      req.resume()
      throw new HttpError(415, 'unsupported_media_type', 'content-type must be application/json')
    }

    const body = await readJsonBody(req, config.maxBodyBytes)
    const request = validateRequest(body, config)
    const content = request.text
    const prefix = framingLine({ title: request.title, frame: config.frame })
    const createUserMessage = await loadMessageFactory()

    const message = await queue.run(request.sessionId, async () => {
      const agent = await resolveTarget(ctx, request.sessionId)
      const built = buildMessage(createUserMessage, { prefix, text: content })
      if (request.wake ?? config.wake) {
        // Through the inbox: opens a new turn and renders as the turn's trigger row.
        agent.followup(built)
      } else {
        // Straight into the log: joins the model-visible history without claiming
        // a turn, so the chat shows it as a plain context injection row.
        const session = agent.session
        if (session === undefined || typeof session.append !== 'function') {
          throw new HttpError(503, 'unavailable', 'the session is not writable for a silent delivery')
        }
        session.append('user/message', built, { surfaceOp: 'append' })
      }
      return built
    }, config.queueTimeoutMs)

    sendJson(res, 202, {
      sessionId: request.sessionId,
      messageId: String(message.id),
    })
    log(ctx, 'info',
      `ilina-context-insert: delivered ${String(content.length)} chars to ${request.sessionId} (${String(message.id)})`,
    )
  } catch (error) {
    if (error instanceof HttpError) {
      if (!res.headersSent) sendJson(res, error.status, { error: { code: error.code, message: error.message } })
      return
    }
    log(ctx, 'error', 'ilina-context-insert: unexpected failure', error)
    if (!res.headersSent) sendJson(res, 500, { error: { code: 'internal', message: 'unexpected failure' } })
  }
}

/**
 * 注册路由。webServer 由 Cordis 注入，卸载时自动注销。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {Record<string, unknown>} [input] - loader 传入的 config。
 * @returns {void}
 */
export function apply(ctx, input) {
  const config = resolveConfig(input)
  if (typeof process.env[config.tokenEnv] !== 'string' || process.env[config.tokenEnv].length === 0) {
    throw new Error(`ilina-context-insert: environment variable ${config.tokenEnv} must be set before startup`)
  }

  const queue = new SessionQueue()
  const route = {
    kind: 'exact',
    path: config.path,
    handler: (req, res) => handle(ctx, config, queue, req, res),
  }
  ctx.effect(() => ctx.webServer.register(route), 'ilina-context-insert: route')
}
