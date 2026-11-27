import { createContext } from 'react'
import type { ToolResultImage } from '@/lib/toolResultContent'

export type GalleryImage = {
  src: string
  name: string
  /** The original file, for opening in the system application. */
  path?: string
  /** Tool pixels are decoded only while their gallery thumbnail or preview is mounted. */
  inline?: ToolResultImage
}

/** Snapshot loaded history when a viewer opens, including virtualized-away rows. */
export const ConversationImageGalleryContext = createContext<(() => GalleryImage[] | Promise<GalleryImage[]>) | null>(null)

function hasCapturedPixels(image: GalleryImage): boolean {
  return Boolean(image.inline) || /^(?:data|blob):/i.test(image.src)
}

export function sameGalleryImage(left: GalleryImage, right: GalleryImage): boolean {
  if (left.inline && right.inline) {
    // Offloaded images carry a URL and an empty `data`; comparing bodies alone
    // would treat any two of them as the same picture. The URL is the identity.
    if (left.inline.url || right.inline.url) return left.inline.url === right.inline.url
    return left.inline.mediaType === right.inline.mediaType && left.inline.data === right.inline.data
  }
  return Boolean(left.src && left.src === right.src)
    // A capture keeps its pixels even after the source file is overwritten. Only
    // live file references can use their shared path as the image identity.
    || Boolean(left.path && left.path === right.path && !hasCapturedPixels(left) && !hasCapturedPixels(right))
}
