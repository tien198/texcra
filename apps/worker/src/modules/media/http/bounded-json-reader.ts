import { err, internalMediaError, ok, toMediaDomainError } from '../domain'
import type { MediaDomainError, Result } from '../domain'

export const DEFAULT_MAX_JSON_BYTES = 64 * 1024

/** Only small JSON control responses are buffered, with a hard byte ceiling. */
export async function readBoundedJson(
  response: Response,
  maxBytes: number = DEFAULT_MAX_JSON_BYTES,
): Promise<Result<unknown, MediaDomainError>> {
  if (!response.body) {
    return err(internalMediaError('The processor returned an empty response.'))
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''

  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) {
        const overflowError = internalMediaError(
          'The processor response was too large.',
        )
        await reader.cancel(overflowError).catch(() => undefined)
        return err(overflowError)
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
    return ok(JSON.parse(text) as unknown)
  } catch (cause) {
    await reader.cancel(cause).catch(() => undefined)
    return err(
      toMediaDomainError(
        cause,
        'INTERNAL_ERROR',
        'The processor returned an invalid JSON response.',
      ),
    )
  } finally {
    reader.releaseLock()
  }
}
