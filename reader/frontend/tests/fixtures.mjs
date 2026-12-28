import { test as base, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const host = '127.0.0.1'

export async function localPort() {
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

export async function serve(data) {
  const port = await localPort()
  const url = 'http://' + host + ':' + port
  let child
  let token
  const api = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(url + '/api/' + path, {
      method, headers: { 'X-Zhimo': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(path + ' ' + response.status + ' ' + await response.text())
    return response.json()
  }
  const stop = async () => {
    if (child?.exitCode !== null) return
    const closed = once(child, 'close')
    let forced=false
    const timer = setTimeout(() => { forced=true; child.kill() }, 9000)
    if (token) {
      // A successful restore intentionally invalidates the initial token.
      // Verify the isolated folder again before closing that test instance.
      const page=await fetch(url+'/').then(r=>r.text(),()=> '')
      const current=page.match(/name="zhimo-token" content="([^"]+)"/)
      if (current) {
        token=current[1]
        const info=await api('diagnostics').catch(()=>null)
        if (info?.folder===data) await api('quit', {}).catch(()=>{})
      }
    }
    const [code,signal]=await closed
    clearTimeout(timer)
    if(forced || code!==0) throw new Error('Test server failed to close cleanly: '+(signal||code))
  }
  const start = async () => {
    const before = performance.now()
    token = undefined
    child = spawn(join(root,'.venv','Scripts','python.exe'), [
      '-B','-m','reader','--no-open','--data',data,'--port',String(port),
    ], {cwd:root, windowsHide:true, stdio:'ignore'})
    try {
      for (let n=0; n<150; n++) {
        if (child.exitCode !== null) break
        const page = await fetch(url + '/').then(r => r.text(), () => '')
        const match = page.match(/name="zhimo-token" content="([^"]+)"/)
        if (match) {
          token = match[1]
          const info = await api('diagnostics')
          if (info.folder !== data) {
            token = undefined
            throw new Error('Test storage mismatch')
          }
          return performance.now() - before
        }
        await delay(80)
      }
      throw new Error('Test server did not start')
    } catch (error) {
      await stop()
      throw error
    }
  }
  const startup = await start()
  return { url, api, stop, start, startup }
}

export const test = base.extend({
  server: async ({}, use, info) => {
    const server = await serve(info.outputPath('data'))
    try { await use(server) } finally { await server.stop() }
  },
  read: async ({ page, server }, use) => {
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', req => {
      if (new URL(req.url()).origin !== server.url) errors.push('Unexpected request ' + req.url())
    })
    const paper = page.locator('.central .paper-scroll')
    const button = name => page.getByRole('button',{ name, exact:true })
    const loaded = async id => {
      await paper.locator('[data-doc="'+id+'"]').first().waitFor({state:'attached'})
      await settle(page)
    }
    const open = async (id = 'ch00', pos, settings = {}) => {
      if (pos) await server.api('progress/'+id,{pos:{doc:id,...pos}},'PUT')
      await server.api('settings',{lastDoc:id,...settings},'PATCH')
      await page.goto(server.url)
      await loaded(id)
    }
    const mode = async label => {
      await button('阅读排版').click()
      await button(label).click()
      await button('完成').click()
      await settle(page)
    }
    await use({ paper, button, open, loaded, mode })
    expect(errors).toEqual([])
  },
})
export { expect }

export async function settle(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))))
}

export async function position(paper, anchor) {
  return paper.evaluate((root, at) => {
    const frame = root.getBoundingClientRect()
    const intersects = r => r.right > frame.left && r.left < frame.right && r.bottom > frame.top && r.top < frame.bottom
    const visible = [...root.querySelectorAll('[data-block]')].filter(el => [...el.getClientRects()].some(intersects))
    const block = root.querySelector('[data-doc="'+at.doc+'"][data-block="'+at.i+'"]')
    const walker = block && document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
    let offset = at.offset || 0
    let point
    while(walker?.nextNode()) {
      const node = walker.currentNode
      if (node.length > offset) {
        const range = document.createRange()
        range.setStart(node, offset)
        range.setEnd(node, offset+1)
        point = range.getBoundingClientRect()
        break
      }
      offset -= node.length
    }
    return {
      inView: !!point && intersects(point),
      y: point && Math.round(point.top-frame.top),
      first: visible[0]?.dataset.block, last: visible.at(-1)?.dataset.block,
      x: root.scrollLeft, width: root.clientWidth, total: root.scrollWidth,
    }
  }, anchor)
}
