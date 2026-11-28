import { createFileRoute } from '@tanstack/react-router'
import { getCloudflareBindings } from '#/cloudflare/bindings'
import { handleImageUpload } from '#/modules/media/workflows'
import { uploadAuthMiddleware } from '#/modules/auth'

export {
  createUploadAuthMiddleware,
  uploadAuthMiddleware,
} from '#/modules/auth'
export {
  handleImageUpload,
  IDEMPOTENCY_KEY_HEADER,
  LEASE_TICKET_HEADER,
  parseIncomingUploadMetadata,
  validateIdentifier,
} from '#/modules/media'
export type { IncomingUploadMetadata } from '#/modules/media'

export const Route = createFileRoute('/api/upload')({
  server: {
    middleware: [uploadAuthMiddleware],
    handlers: {
      POST: ({ request }) =>
        handleImageUpload(request, getCloudflareBindings(request)),
    },
  },
})
