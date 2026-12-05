// 宿主半体：给「录音时把话筒以外的声音全静音」开一扇小门。
//
// 为什么必须放在宿主：浏览器半体碰不到系统输出。麦克风收的是空气里的声音，
// 外放的音乐/视频/提示音会一起被录进去 —— 在系统层静音是唯一干净的解法。
//
// 客户端（client.js）在开始录音前 GET /dictation/silence?on=1，录完 GET …?on=0。
// 服务只绑 127.0.0.1，且带 3 分钟兜底自动恢复：万一半路卡住，也不会把整台机器
// 一直静音着。
import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'

export const name = 'dictation-turbo'

/** 小门端口（和 client.js 里的 SILENCE_BASE 对应）。 */
const PORT = 3918
/** 静音后最多维持这么久就自动恢复（录音最长 120 秒，留余量）。 */
const SAFETY_MS = 180000

let server = null
/** 静音前的原始状态：{ volume, muted }。null = 当前没有静音。 */
let saved = null
let safetyTimer = null
let exitHookInstalled = false

function log(...args) {
  try { console.log('[dictation-turbo]', ...args) } catch (e) { /* 忽略 */ }
}

function osa(script, timeout = 4000) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', script], { timeout }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout || '').trim())
    })
  })
}

/** 记下当前输出状态并把系统输出静音。重复调用不会覆盖已保存的原状态。 */
async function silenceOn() {
  if (saved) return saved
  const raw = await osa('get volume settings')
  const vm = /output volume:\s*(\d+)/.exec(raw)
  const volume = vm ? Number(vm[1]) : 60
  const muted = /output muted:\s*true/.test(raw)
  await osa('set volume output muted true')
  saved = { volume, muted }
  if (safetyTimer) clearTimeout(safetyTimer)
  safetyTimer = setTimeout(() => { silenceOff().catch(() => {}) }, SAFETY_MS)
  log('系统输出已静音（原音量 ' + volume + '，原本' + (muted ? '静音' : '有声') + '）')
  return saved
}

/** 恢复录音前的输出状态。原本就静音的，恢复后仍是静音。 */
async function silenceOff() {
  if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null }
  if (!saved) return null
  const s = saved
  saved = null
  const cmd = s.muted
    ? 'set volume output volume ' + s.volume + ' output muted true'
    : 'set volume output volume ' + s.volume + ' output muted false'
  await osa(cmd)
  log('系统输出已恢复')
  return s
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': 'no-store',
  }
}

function json(res, code, body) {
  res.writeHead(code, Object.assign({}, corsHeaders(), { 'Content-Type': 'application/json' }))
  res.end(JSON.stringify(body))
}

function handle(req, res) {
  let url
  try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch (e) { res.writeHead(400); res.end(); return }
  if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders()); res.end(); return }

  if (url.pathname === '/dictation/silence') {
    const on = url.searchParams.get('on')
    const job = (on === '0' || on === 'false' || on === 'off') ? silenceOff() : silenceOn()
    job.then(() => {
      json(res, 200, { ok: true, silenced: !!saved })
    }).catch((e) => {
      json(res, 500, { ok: false, error: String((e && e.message) || e) })
    })
    return
  }

  if (url.pathname === '/dictation/state') {
    json(res, 200, { ok: true, silenced: !!saved, saved: saved })
    return
  }

  res.writeHead(404, corsHeaders())
  res.end('not found')
}

function ensureServer() {
  if (server) return
  try {
    const srv = createServer(handle)
    srv.on('error', (e) => {
      log('小门没开成：' + ((e && e.message) || e))
      server = null
    })
    srv.listen(PORT, '127.0.0.1', () => log('小门已开 127.0.0.1:' + PORT))
    // 别让这个小服务拖着进程不退出
    if (typeof srv.unref === 'function') srv.unref()
    server = srv
  } catch (e) {
    log('起不来：' + ((e && e.message) || e))
    server = null
  }
}

/** DSH 退出时把输出恢复 —— 别把用户的机器留在静音上。 */
function installExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    if (!saved) return
    const s = saved
    saved = null
    try {
      execFileSync('/usr/bin/osascript', ['-e', s.muted
        ? 'set volume output volume ' + s.volume + ' output muted true'
        : 'set volume output volume ' + s.volume + ' output muted false'], { timeout: 2000 })
    } catch (e) { /* 尽力而为 */ }
  })
}

export function apply() {
  ensureServer()
  installExitHook()
}
