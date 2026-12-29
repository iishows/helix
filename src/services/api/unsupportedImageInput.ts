/**
 * Wording that names a problem with a *particular image* (format, MIME type,
 * size, animation, image count, broken data, unreachable URL) rather than a
 * model that cannot see images at all. The model still accepts other images, so
 * classifying these as "model lacks vision" would be wrong and would strip
 * every later image for a model that is actually multimodal.
 *
 * Shared so the CLI error mapper and the desktop proxy (which retries OpenAI
 * Chat requests without images) agree on the boundary.
 */
const IMAGE_CONTENT_PROBLEM = new RegExp([
  String.raw`\bmime\b`, String.raw`\bformats?\b`, String.raw`\bgif\b`, 'animated', 'image type',
  'multiple images', 'too many images', 'number of images',
  'too large', 'exceed', String.raw`\bsize\b`, 'dimension', 'resolution', 'pixel',
  'corrupt', 'decod', 'base64', 'download', 'fetch', 'could not process', 'unable to process', 'region',
].join('|'), 'i')

/** True when the wording names a problem with one image, not a text-only model. */
export function isImageContentProblemMessage(message: string): boolean {
  return IMAGE_CONTENT_PROBLEM.test(message)
}

/**
 * Recognizes provider errors that reject image input for a text-only model.
 *
 * Kept free of CLI state so both the CLI error mapper and the desktop proxy
 * (which retries OpenAI Chat requests without images) share one definition.
 */
export function isUnsupportedImageInputErrorMessage(message: string): boolean {
  const raw = message.toLowerCase()
  // vLLM: "<model> is not a multimodal model" names the modality, not images.
  if (/\bnot an? (multimodal|multi-modal|vision) model\b/.test(raw)) return true
  if (!raw.includes('image')) return false
  // "unsupported image format", "image type gif is not supported": the image is
  // the problem, not the model's modality. Checked before the broad vocabulary
  // below so a content problem is never read as a text-only model.
  if (isImageContentProblemMessage(raw)) return false
  if (isOpenAIImageUrlTextOnlySchemaError(raw)) {
    return true
  }
  return (
    raw.includes('not support') ||
    raw.includes('not supported') ||
    raw.includes('unsupported') ||
    raw.includes('vision') ||
    raw.includes('multimodal') ||
    raw.includes('multi-modal') ||
    raw.includes('modality')
  )
}

function isOpenAIImageUrlTextOnlySchemaError(raw: string): boolean {
  if (!raw.includes('image_url')) return false
  if (
    raw.includes('not allowed') ||
    raw.includes('not permitted') ||
    raw.includes('disallowed') ||
    raw.includes('forbidden') ||
    raw.includes('only supported by certain models')
  ) {
    return true
  }
  if (!raw.includes('text')) return false
  return (
    raw.includes('expected') ||
    raw.includes('input should be') ||
    raw.includes('not one of') ||
    raw.includes('permitted') ||
    raw.includes('received') ||
    raw.includes('unknown variant') ||
    raw.includes('invalid value') ||
    raw.includes('invalid type') ||
    raw.includes('valid enumeration') ||
    raw.includes('only text')
  )
}
