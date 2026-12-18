import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04])
const IMAGING = spawnSync('python3', ['-c', 'import numpy, PIL']).status === 0

const TOOLS = [
  { tool_id: 'camera.look', semantics: 'query', input_schema: { type: 'object', properties: {} } },
  { tool_id: 'motion.move_pose', semantics: 'query', input_schema: { type: 'object', properties: {} } },
  { tool_id: 'manipulation.pick', semantics: 'query', input_schema: { type: 'object', properties: {} } },
]

function wire(data, contentType) {
  return { type: 'image', content_type: contentType, data: data.toString('base64') }
}

function images(result) {
  return result.images.map(image => [image.name, image.contentType, Buffer.from(image.data)])
}

function pixels(data) {
  const script = `import base64, io, sys
from PIL import Image
image = Image.open(io.BytesIO(base64.b64decode(sys.argv[1])))
print(list(image.getdata()))`
  const output = spawnSync('python3', ['-c', script, data.toString('base64')], { encoding: 'utf8' })
  assert.equal(output.status, 0, output.stderr)
  return output.stdout.trim()
}

async function withCamera(t, outputs, replies = {}) {
  const sent = []
  const dispatch = async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: { started_at: 'test', tools: TOOLS } }
    if (method === 'tool') {
      sent.push(params.arguments)
      const reply = replies[params.tool]
      if (reply !== undefined) return reply
      return { ok: true, value: outputs }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const started = await startKernel(t, dispatch)
  return { ...started, sent }
}

test('an image a tool returns is an Image object and is not shown by itself', async t => {
  const { kernel } = await withCamera(t, { view: wire(PNG, 'image/png'), n: 1 })
  const result = await kernel.run(`arm = forge.skill("dual-arm")
r = arm.camera.look()
print(r)
print(type(r["view"]).__name__, r["view"].content_type, len(r["view"].data))
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'view': Image(image/png, 8 bytes, not shown), 'n': 1}\nImage image/png 8\n")
  assert.deepEqual(result.images, [])
})

test('show(image) hands it over, named after the tool and the field', async t => {
  const { kernel } = await withCamera(t, { view: wire(PNG, 'image/png'), n: 1 })
  const result = await kernel.run(`arm = forge.skill("dual-arm")
r = arm.camera.look()
show(r["view"])
print(r["view"])
`)
  assert.equal(result.ok, true)
  assert.deepEqual(images(result), [['dual-arm camera.look view', 'image/png', PNG]])
  assert.equal(result.output, 'Image(image/png, 8 bytes, shown)\n')
})

test('show(result) hands over every image in it, in order; a caption names them', async t => {
  const { kernel } = await withCamera(t, {
    top: wire(JPEG, 'image/jpeg'),
    arms: [{ wrist: wire(PNG, 'image/png') }],
  })
  const result = await kernel.run(`arm = forge.skill("dual-arm")
r = arm.camera.look()
show(r)
show(r, caption="after pick")
`)
  assert.equal(result.ok, true)
  assert.deepEqual(result.images.map(image => image.name), [
    'dual-arm camera.look top',
    'dual-arm camera.look arms[0].wrist',
    'after pick',
    'after pick',
  ])
  assert.deepEqual(result.images.map(image => [image.contentType, Buffer.from(image.data)]), [
    ['image/jpeg', JPEG],
    ['image/png', PNG],
    ['image/jpeg', JPEG],
    ['image/png', PNG],
  ])
})

test('other fields of an image object stay with it as meta', async t => {
  const top = { ...wire(JPEG, 'image/jpeg'), camera: 'head', depth: wire(PNG, 'image/png') }
  const { kernel, sent } = await withCamera(t, { top })
  const meta = await kernel.run(`arm = forge.skill("dual-arm")
r = arm.camera.look()
print(r["top"].meta["camera"], r["top"].meta["depth"])
`)
  assert.equal(meta.ok, true)
  assert.equal(meta.output, 'head Image(image/png, 8 bytes, not shown)\n')
  const shown = await kernel.run('show(r)')
  assert.equal(shown.ok, true)
  assert.deepEqual(shown.images.map(image => image.name), [
    'dual-arm camera.look top',
    'dual-arm camera.look top.depth',
  ])
  const moved = await kernel.run('arm.motion.move_pose(view=r["top"])')
  assert.equal(moved.ok, true)
  assert.deepEqual(sent[1], { view: top })
})

test('show() takes an image file and image bytes', async t => {
  const { kernel, cwd } = await withCamera(t, {})
  await writeFile(join(cwd, 'shot.png'), PNG)
  const result = await kernel.run(`show("shot.png")
show(bytes.fromhex("${JPEG.toString('hex')}"), caption="raw")
`)
  assert.equal(result.ok, true)
  assert.deepEqual(images(result), [
    ['shot.png', 'image/png', PNG],
    ['raw', 'image/jpeg', JPEG],
  ])
})

test('show() takes a figure or a PIL-style image by asking it for PNG bytes', async t => {
  const { kernel } = await withCamera(t, {})
  const result = await kernel.run(`class Figure:
  def savefig(self, target, format):
    assert format == 'png', format
    target.write(bytes.fromhex("${PNG.toString('hex')}"))

class Picture:
  size = (1, 1)
  def save(self, target, format):
    assert format == 'PNG', format
    target.write(bytes.fromhex("${PNG.toString('hex')}"))

show(Figure())
show(Picture(), caption="crop")
`)
  assert.equal(result.ok, true)
  assert.deepEqual(images(result), [
    ['image', 'image/png', PNG],
    ['crop', 'image/png', PNG],
  ])
})

test('show() refuses what is not an image and says what an array needs', async t => {
  const { kernel } = await withCamera(t, {})
  const result = await kernel.run(`import sys

def failure(fn):
  try:
    fn()
  except Exception as exc:
    return type(exc).__name__, str(exc)
  return 'no error', ''

name, message = failure(lambda: show(b"not an image"))
print('bytes', name, message)
name, message = failure(lambda: show(123))
print('int', name, message)
print('bmp', failure(lambda: show(Image("image/bmp", b"BM")))[0])
sys.modules["PIL"] = None
class Array:
  __array_interface__ = {}
name, message = failure(lambda: show(Array()))
print('array', name, message)
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, [
    'bytes ValueError not a PNG, JPEG, WebP or GIF image',
    'int TypeError show() takes an Image, a tool result, an image file, image bytes, an array, a PIL image or a matplotlib figure',
    'bmp ValueError',
    'array TypeError show() needs numpy and Pillow to encode an array: install numpy pillow',
  ].join('\n') + '\n')
})

test(
  'show() turns float and bool arrays into 8-bit images',
  { skip: !IMAGING && 'needs numpy and Pillow in python3' },
  async t => {
    const { kernel } = await withCamera(t, {})
    const result = await kernel.run(`import numpy as np
show(np.array([[0.0, 1.0], [3.0, float("nan")]]))
show(np.array([[0.0, 0.2], [1.0, float("inf")]]))
show(np.array([[True, False], [False, True]]))
`)
    assert.equal(result.ok, true)
    assert.deepEqual(result.images.map(image => image.contentType), ['image/png', 'image/png', 'image/png'])
    assert.deepEqual(result.images.map(image => pixels(Buffer.from(image.data))), [
      '[0, 85, 255, 0]',
      '[0, 51, 255, 0]',
      '[255, 0, 0, 255]',
    ])
  },
)

test('a final expression that is an image echoes text only', async t => {
  const { kernel } = await withCamera(t, { view: wire(PNG, 'image/png') })
  const result = await kernel.run(`arm = forge.skill("dual-arm")
arm.camera.look()["view"]
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'Image(image/png, 8 bytes, not shown)\n')
  assert.deepEqual(result.images, [])
})

test('an Image passed to a tool goes out in the agreed JSON shape, whether a tool or the code made it', async t => {
  const { kernel, sent } = await withCamera(t, { view: wire(PNG, 'image/png') })
  const result = await kernel.run(`arm = forge.skill("dual-arm")
r = arm.camera.look()
arm.motion.move_pose(arm="left", ref={"frames": [r["view"]]})
mask = Image("image/png", r["view"].data)
arm.motion.move_pose(mask=mask)
`)
  assert.equal(result.ok, true)
  assert.deepEqual(sent[1], { arm: 'left', ref: { frames: [wire(PNG, 'image/png')] } })
  assert.deepEqual(sent[2], { mask: wire(PNG, 'image/png') })
})

test('images in the details of a failure are Image objects too', async t => {
  const { kernel } = await withCamera(t, {}, {
    'manipulation.pick': {
      ok: false,
      error: {
        kind: 'failed',
        code: 'GRASP_SLIPPED_OR_EMPTY',
        message: 'gripper closed on nothing',
        retryable: true,
        details: { snapshot: wire(JPEG, 'image/jpeg') },
        skill: 'dual-arm',
        tool: 'manipulation.pick',
        invocationId: 'inv-1',
      },
    },
  })
  const result = await kernel.run(`arm = forge.skill("dual-arm")
try:
  arm.manipulation.pick()
except ToolError as e:
  show(e.details["snapshot"])
`)
  assert.equal(result.ok, true)
  assert.deepEqual(images(result), [['dual-arm manipulation.pick error.snapshot', 'image/jpeg', JPEG]])
})

test('images shown before an error still come back', async t => {
  const { kernel } = await withCamera(t, { view: wire(PNG, 'image/png') })
  const result = await kernel.run(`arm = forge.skill("dual-arm")
show(arm.camera.look())
1 / 0
`)
  assert.equal(result.ok, false)
  assert.deepEqual(images(result), [['dual-arm camera.look view', 'image/png', PNG]])
})
