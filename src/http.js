/** HTTP helpers for the ilina-context-insert endpoint: body reading, errors, auth, replies. */
import { timingSafeEqual } from 'node:crypto'

/** One request failure carrying the status and stable code the endpoint reports. */
export class HttpError extends Error {
  /**
   * @param {number} status - HTTP status to answer with.
   * @param {string} code - stable machine-readable error code.
   * @param {string} message - human-readable diagnostic.
   */
  constructor(status, code, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

/**
 * Read a bounded JSON object body.
 * @param {import('node:http').IncomingMessage} req - request to read.
 * @param {number} maxBytes - maximum accepted body size in bytes.
 * @returns {Promise<Record<string, unknown>>} the parsed JSON object.
 * @throws {HttpError} 400 for an empty, undecodable, or non-object body; 413 when oversize.
 */
export async function readJsonBody(req, maxBytes) {
  const declared = req.headers['content-length']
  if (declared !== undefined) {
    const length = Number(declared)
    if (Number.isSafeInteger(length) && length > maxBytes) {
      req.resume()
      throw new HttpError(413, 'payload_too_large', `request body exceeds ${String(maxBytes)} bytes`)
    }
  }

  const chunks = []
  let total = 0
  const buffer = await new Promise((resolve, reject) => {
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      req.resume()
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > maxBytes) {
        fail(new HttpError(413, 'payload_too_large', `request body exceeds ${String(maxBytes)} bytes`))
        return
      }
      chunks.push(bytes)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (error) => fail(error))
  })

  if (buffer.length === 0) throw new HttpError(400, 'invalid_request', 'request body is empty')
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new HttpError(400, 'invalid_request', 'request body is not valid UTF-8')
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'invalid_request', 'request body is not valid JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'invalid_request', 'request body must be a JSON object')
  }
  return value
}

/**
 * Answer one request with a JSON body.
 * @param {import('node:http').ServerResponse} res - response to own.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable body.
 * @param {Record<string, string>} [extraHeaders] - additional headers.
 * @returns {void}
 */
export function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(body))
}

/**
 * Answer one request with an empty body.
 * @param {import('node:http').ServerResponse} res - response to own.
 * @param {number} status - HTTP status.
 * @param {Record<string, string>} [extraHeaders] - additional headers.
 * @returns {void}
 */
export function sendEmpty(res, status, extraHeaders = {}) {
  res.writeHead(status, { 'cache-control': 'no-store', ...extraHeaders })
  res.end()
}

/**
 * Check one `Authorization: Bearer` header against the configured token.
 * @param {string | undefined} header - raw Authorization header.
 * @param {string} expected - configured token.
 * @returns {boolean} whether the header carries exactly the expected token.
 */
export function bearerMatches(header, expected) {
  if (typeof header !== 'string' || typeof expected !== 'string' || expected.length === 0) return false
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim())
  if (match === null) return false
  const presented = Buffer.from(match[1], 'utf8')
  const secret = Buffer.from(expected, 'utf8')
  if (presented.length !== secret.length) return false
  return timingSafeEqual(presented, secret)
}

/**
 * Whether a Content-Type header names JSON.
 * @param {string | undefined} header - raw Content-Type header.
 * @returns {boolean} whether the media type is application/json.
 */
export function isJsonContentType(header) {
  return typeof header === 'string' && /^application\/json(?:\s*;|$)/i.test(header.trim())
}
