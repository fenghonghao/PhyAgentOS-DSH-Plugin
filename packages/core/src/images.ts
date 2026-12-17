/** One image taken out of a tool result. */
export interface ResultImage {
  /** The field the image was in, such as `outputs.top`. */
  readonly name: string
  readonly contentType: string
  readonly data: Uint8Array
}

/**
 * Take the images out of a JSON tool result.
 *
 * An image is an object `{ "type": "image", "content_type": "image/jpeg", "data": "<base64>" }`
 * at any depth. Only its `data` is dropped from the value; a value without images
 * is returned as is.
 */
export function extractImages<T>(value: T): { value: T; images: ResultImage[] } {
  const images: ResultImage[] = []

  const take = (name: string, contentType: string, base64: string): void => {
    const data = Buffer.from(base64, 'base64')
    // `toolCall` keeps the raw gateway payload under these fields, repeating `outputs`; that copy is not another image.
    if (/^(data|status|result)\./.test(name) && images.some(image => name.endsWith(`.${image.name}`) && data.equals(image.data))) return
    images.push({ name, contentType, data })
  }

  const visit = (node: unknown, path: string): unknown => {
    if (typeof node !== 'object' || node === null) return node
    if (Array.isArray(node)) return node.map((item, index) => visit(item, `${path}[${index}]`))
    const { data, ...rest } = node as Record<string, unknown>
    const { type, content_type: contentType } = rest
    const isImage = type === 'image' && typeof contentType === 'string' && typeof data === 'string'
    if (isImage) take(path, contentType, data)
    const fields = Object.entries(isImage ? rest : node)
    return Object.fromEntries(fields.map(([key, item]) => [key, visit(item, path === '' ? key : `${path}.${key}`)]))
  }

  const rest = visit(value, '') as T
  return { value: images.length === 0 ? value : rest, images }
}

/** Replace every image in a JSON value by a one-line summary such as `Image(image/png, 48213 bytes)`. */
export function summarizeImages(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map(summarizeImages)
  const record = value as Record<string, unknown>
  const contentType = record['content_type']
  const data = record['data']
  if (record['type'] === 'image' && typeof contentType === 'string' && typeof data === 'string') {
    return `Image(${contentType}, ${Buffer.byteLength(data, 'base64')} bytes)`
  }
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, summarizeImages(item)]))
}
