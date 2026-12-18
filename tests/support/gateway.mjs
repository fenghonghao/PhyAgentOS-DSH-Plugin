import { createServer } from 'node:http'

const DEFAULT_ERROR = { code: 'REFUSED', message: 'refused by the gateway', retryable: false }

const TERMINAL_EVENTS = {
  completed: 'executor_completed',
  failed: 'executor_failed',
  cancelled: 'cancelled',
  stopped: 'stopped',
}

/**
 * A Gateway on a free local port, closed with the test.
 * `tools` maps a tool id of the form "<endpoint>.<operation>" to
 * { semantics, result?, http?, error?, hang?, durationMs?, acceptAfterMs?, acceptStatus?, noInvocationId?, cancel?, events?, statusFirst?, statusAfterCancel?, resultAfterCancel?, stallAfterCancel? }.
 * `statusFirst` is the HTTP status of the first status read of an invocation.
 * Returns { url, seen, bodies }: `seen` lists every request as "METHOD /path", in order;
 * `bodies` maps "METHOD /path" to the parsed JSON body of the last such request.
 */
export async function startGateway(t, tools) {
  const seen = []
  const bodies = {}
  const invocations = new Map()
  const timers = new Set()
  let nextInvocation = 0

  const schedule = (ms, fn) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      fn()
    }, ms)
    timers.add(timer)
    return timer
  }

  const clearTimer = timer => {
    timers.delete(timer)
    clearTimeout(timer)
  }

  const sendJson = (res, status, payload) => {
    if (res.writableEnded || res.destroyed) return
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(payload))
  }

  const refuse = (res, config) => {
    sendJson(res, config.http, {
      ok: false,
      message: 'refused',
      error: config.error ?? DEFAULT_ERROR,
    })
  }

  const resultOf = (config, args) => {
    if (config.result === undefined) return { status: 'succeeded', outputs: {} }
    return typeof config.result === 'function' ? config.result(args) : config.result
  }

  const stall = res => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.flushHeaders()
  }

  const writeTerminal = (res, state) => {
    if (res.writableEnded || res.destroyed) return
    const event = TERMINAL_EVENTS[state.phase] ?? 'executor_completed'
    res.write(`event: ${event}\ndata: ${JSON.stringify({ phase: state.phase })}\n\n`)
    res.end()
  }

  const notify = state => {
    for (const listener of [...state.listeners]) {
      state.listeners.delete(listener)
      listener()
    }
  }

  const setTerminal = (state, phase, result) => {
    if (state.timer !== undefined) {
      clearTimer(state.timer)
      state.timer = undefined
    }
    state.phase = phase
    state.result = result
    state.terminal = true
    notify(state)
  }

  const createInvocation = (config, args) => {
    const id = `inv-${++nextInvocation}`
    const state = {
      id,
      config,
      args,
      phase: 'running',
      result: null,
      terminal: false,
      touchedByCancel: false,
      listeners: new Set(),
      timer: undefined,
    }
    invocations.set(id, state)
    const finish = () => {
      if (state.terminal) return
      const result = resultOf(config, args)
      setTerminal(state, result?.status === 'succeeded' ? 'completed' : 'failed', result)
    }
    if (!config.hang) {
      if (config.durationMs === undefined) finish()
      else state.timer = schedule(config.durationMs, finish)
    }
    return state
  }

  const server = createServer((req, res) => {
    const method = req.method ?? 'GET'
    const path = req.url ?? '/'
    const key = `${method} ${path}`
    seen.push(key)
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => {
      raw += chunk
    })
    req.on('end', () => {
      let body
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw)
          bodies[key] = body
        } catch {
          body = undefined
        }
      }
      handle(method, path, body, res)
    })
  })

  const handle = (method, path, body, res) => {
    if (method === 'GET' && path === '/tools') {
      sendJson(res, 200, {
        ok: true,
        data: {
          tools: Object.entries(tools).map(([toolId, config]) => {
            const dot = toolId.lastIndexOf('.')
            return {
              tool_id: toolId,
              semantics: config.semantics,
              endpoint_id: dot < 0 ? toolId : toolId.slice(0, dot),
              operation: dot < 0 ? '' : toolId.slice(dot + 1),
              description: '',
              input_schema: { type: 'object', properties: {} },
            }
          }),
        },
      })
      return
    }

    if (method === 'POST' && path.startsWith('/tools/') && path.endsWith(':invoke')) {
      const target = decodeURIComponent(path.slice('/tools/'.length, -':invoke'.length))
      const record = typeof body === 'object' && body !== null ? body : {}
      const args = record.arguments ?? {}
      if (target.includes('/')) {
        const slash = target.indexOf('/')
        const endpoint = target.slice(0, slash)
        const operation = target.slice(slash + 1)
        const config = tools[`${endpoint}.${operation}`]
        if (config === undefined) {
          sendJson(res, 404, { ok: false, message: 'unknown tool' })
          return
        }
        if (config.http !== undefined) {
          refuse(res, config)
          return
        }
        const reply = () => {
          sendJson(res, 200, {
            ok: true,
            data: {
              endpoint_id: endpoint,
              response: { outcome: 'completed', result: resultOf(config, args) },
            },
          })
        }
        if (config.durationMs !== undefined) schedule(config.durationMs, reply)
        else reply()
        return
      }
      const config = tools[target]
      if (config === undefined) {
        sendJson(res, 404, { ok: false, message: 'unknown tool' })
        return
      }
      if (config.http !== undefined) {
        refuse(res, config)
        return
      }
      const state = createInvocation(config, args)
      const receipt = {
        ok: true,
        data: {
          ...(config.noInvocationId ? {} : { invocation_id: state.id }),
          phase: 'dispatching',
        },
      }
      const reply = () => sendJson(res, config.acceptStatus ?? 202, receipt)
      if (config.acceptAfterMs !== undefined) schedule(config.acceptAfterMs, reply)
      else reply()
      return
    }

    const eventsMatch = method === 'GET' && path.match(/^\/invocations\/([^/]+)\/events$/)
    if (eventsMatch !== null && eventsMatch !== false) {
      const state = invocations.get(decodeURIComponent(eventsMatch[1]))
      if (state === undefined) {
        sendJson(res, 404, { ok: false, message: 'unknown invocation' })
        return
      }
      const { config } = state
      if (config.events === false) {
        sendJson(res, 404, { ok: false, message: 'not found' })
        return
      }
      if (typeof config.events === 'number') {
        sendJson(res, config.events, { ok: false, message: 'event stream failed' })
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      res.flushHeaders()
      if (state.terminal) {
        writeTerminal(res, state)
        return
      }
      const listener = () => writeTerminal(res, state)
      state.listeners.add(listener)
      res.on('close', () => state.listeners.delete(listener))
      return
    }

    const resultMatch = method === 'GET' && path.match(/^\/invocations\/([^/]+)\/result$/)
    if (resultMatch !== null && resultMatch !== false) {
      const state = invocations.get(decodeURIComponent(resultMatch[1]))
      if (state === undefined) {
        sendJson(res, 404, { ok: false, message: 'unknown invocation' })
        return
      }
      const { config } = state
      if (state.touchedByCancel) {
        if (config.stallAfterCancel) {
          stall(res)
          return
        }
        if (config.resultAfterCancel !== undefined) {
          sendJson(res, config.resultAfterCancel, { ok: false, message: 'result unavailable' })
          return
        }
      }
      if (state.terminal) {
        sendJson(res, 200, {
          ok: true,
          data: { invocation_id: state.id, status: 'available', result: state.result },
        })
      } else {
        sendJson(res, 200, {
          ok: true,
          data: { invocation_id: state.id, status: 'pending' },
        })
      }
      return
    }

    const statusMatch = method === 'GET' && path.match(/^\/invocations\/([^/]+)$/)
    if (statusMatch !== null && statusMatch !== false) {
      const state = invocations.get(decodeURIComponent(statusMatch[1]))
      if (state === undefined) {
        sendJson(res, 404, { ok: false, message: 'unknown invocation' })
        return
      }
      const { config } = state
      if (config.statusFirst !== undefined && !state.statusFirstSent) {
        state.statusFirstSent = true
        sendJson(res, config.statusFirst, { ok: false, message: 'status unavailable' })
        return
      }
      if (state.touchedByCancel) {
        if (config.stallAfterCancel) {
          stall(res)
          return
        }
        if (config.statusAfterCancel !== undefined) {
          sendJson(res, config.statusAfterCancel, { ok: false, message: 'status unavailable' })
          return
        }
      }
      sendJson(res, 200, {
        ok: true,
        data: { invocation_id: state.id, phase: state.phase },
      })
      return
    }

    const cancelMatch = method === 'POST' && path.match(/^\/invocations\/([^/]+)\/cancel$/)
    if (cancelMatch !== null && cancelMatch !== false) {
      const state = invocations.get(decodeURIComponent(cancelMatch[1]))
      if (state === undefined) {
        sendJson(res, 404, { ok: false, message: 'unknown invocation' })
        return
      }
      state.touchedByCancel = true
      const mode = state.config.cancel ?? 'supported'
      if (mode === 'supported') {
        setTerminal(state, 'cancelled', { status: 'cancelled', outputs: {} })
        sendJson(res, 200, { ok: true, data: { cancel_status: 'accepted' } })
        return
      }
      if (mode === 'unsupported') {
        sendJson(res, 200, { ok: true, data: { cancel_status: 'unsupported' } })
        return
      }
      sendJson(res, 200, { ok: true, data: { cancel_status: 'accepted' } })
      return
    }

    const stopMatch = method === 'POST' && path.match(/^\/invocations\/([^/]+)\/stop$/)
    if (stopMatch !== null && stopMatch !== false) {
      const state = invocations.get(decodeURIComponent(stopMatch[1]))
      if (state === undefined) {
        sendJson(res, 404, { ok: false, message: 'unknown invocation' })
        return
      }
      state.touchedByCancel = true
      setTerminal(state, 'stopped', { status: 'stopped', outputs: {} })
      sendJson(res, 200, { ok: true, data: { invocation_id: state.id, phase: 'stopped' } })
      return
    }

    sendJson(res, 404, { ok: false, message: 'not found' })
  }

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  t.after(() => new Promise(resolveClose => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const state of invocations.values()) state.listeners.clear()
    server.close(resolveClose)
    server.closeAllConnections()
  }))
  const address = server.address()
  return { url: `http://127.0.0.1:${address.port}`, seen, bodies }
}
