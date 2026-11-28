import { createAuthMiddleware } from './auth.middleware'
import { toImageErrorResponse, unauthorizedError } from '#/modules/media'

export function createUploadAuthMiddleware() {
  return createAuthMiddleware({
    onUnauthorized: () =>
      toImageErrorResponse(
        unauthorizedError('Authentication is required to upload images.'),
      ),
    onError: (error) => toImageErrorResponse(error),
  })
}

export const uploadAuthMiddleware = createUploadAuthMiddleware()
