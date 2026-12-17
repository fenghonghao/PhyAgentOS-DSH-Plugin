import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { extractImages, type ResultImage } from '@x-era/forge-core'

/** Output of a tool whose result may carry images: the data as text, then one block per image. */
export const imageOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args: unknown, value: unknown): ContentBlock[] => {
    const { images = [], ...result } = value as { images?: ImageAttachmentRef[] }
    return [
      { type: 'text', text: JSON.stringify(result, null, 2) },
      ...images.map(attachment => ({ type: 'image' as const, attachment })),
    ]
  },
}

/** Save images as DSH attachments. A refusal is returned as text: the work that produced them has already run. */
export async function saveImages(
  ctx: Context,
  images: readonly ResultImage[],
): Promise<{ readonly images: readonly ImageAttachmentRef[] } | { readonly imageError: string }> {
  try {
    const store = ctx.get('attachments')
    if (store === undefined) throw new Error('no attachment store is available')
    const inputs = images.map(({ name, contentType, data }) => ({ name, mediaType: contentType as ImageMediaType, data }))
    return { images: await store.saveImages(inputs) }
  } catch (error) {
    return { imageError: (error as Error).message }
  }
}

/**
 * Store the images of a tool result as DSH attachments and list them under `images`.
 * When DSH cannot take them, the rest of the result is still returned, with the
 * reason in `imageError`: the tool itself has already run.
 */
export async function storeImages(ctx: Context, result: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { value, images } = extractImages(result)
  if (images.length === 0) return value
  return { ...value, ...await saveImages(ctx, images) }
}
