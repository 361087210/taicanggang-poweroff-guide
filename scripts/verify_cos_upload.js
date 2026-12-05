#!/usr/bin/env node
/**
 * 上传保真校验：确认 COS 上的对象与本地文件逐字节一致。
 *
 *   node scripts/verify_cos_upload.js <本地目录> <桶根URL> [键前缀] [--limit N]
 *   node scripts/verify_cos_upload.js vehicle_images \
 *        https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com vehicle_images
 *
 * 判定依据两条，任一不符即视为被改写过：
 *   1. Content-Length 必须等于本地字节数（压缩必然改变字节数）
 *   2. ETag 为 32 位 hex 时即单次 PUT 的 MD5，必须与本地 MD5 相同
 *      （分片上传的 ETag 形如 "xxx-8"，无法直接比对，只校验字节数）
 *
 * 零依赖：只用 Node 内置模块与全局 fetch，不需要 COS SDK。
 * 退出码：0 全部一致 / 1 存在差异 / 2 参数或网络错误
 *
 * 本文件适配自 tcg-poweroff 的 scripts/verify-cos-upload.js：
 *   - 新增 --limit，便于发布前抽样；
 *   - 文件命名改为目标仓库下划线风格；
 *   - 用法与对象键契约见 docs/imports/tcg-poweroff/COS资源上传与校验.md。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const rawArgs = process.argv.slice(2)
let limit = 0
const positional = []
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]
  if (arg === '--limit') {
    limit = Number(rawArgs[++i] || 0)
  } else if (arg.startsWith('--limit=')) {
    limit = Number(arg.slice('--limit='.length) || 0)
  } else {
    positional.push(arg)
  }
}

const LOCAL = positional[0]
const BASE = (positional[1] || '').replace(/\/+$/, '')
const PREFIX = (positional[2] || '').replace(/^\/+|\/+$/g, '')
const CONCURRENCY = 8

if (!LOCAL || !BASE) {
  console.error('用法: node scripts/verify_cos_upload.js <本地目录> <桶根URL> [键前缀] [--limit N]')
  process.exit(2)
}

function walk(dir, out) {
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.')) continue
    const full = path.join(dir, name)
    const st = fs.statSync(full)
    if (st.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function encodeKey(rel) {
  return rel.split(path.sep).map(encodeURIComponent).join('/')
}

function md5File(file) {
  return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex')
}

async function head(url) {
  const res = await fetch(url, { method: 'HEAD', redirect: 'follow' })
  if (!res.ok) return { status: res.status }
  const len = res.headers.get('content-length')
  const etag = (res.headers.get('etag') || '').replace(/^"|"$/g, '')
  const ctype = res.headers.get('content-type') || ''
  return {
    status: res.status,
    size: len === null ? -1 : Number(len),
    etag,
    ctype,
  }
}

async function check(file) {
  const rel = path.relative(LOCAL, file)
  const key = PREFIX ? PREFIX + '/' + encodeKey(rel) : encodeKey(rel)
  const url = BASE + '/' + key
  let info
  try {
    info = await head(url)
  } catch (err) {
    return { file: rel, ok: false, reason: `网络错误: ${err.message}` }
  }
  if (info.status !== 200) {
    return { file: rel, ok: false, reason: `HTTP ${info.status}` }
  }
  const localSize = fs.statSync(file).size
  const localMd5 = md5File(file)
  if (info.size !== localSize) {
    return {
      file: rel,
      ok: false,
      reason: `字节数不一致 本地=${localSize} 远端=${info.size}`,
    }
  }
  if (/^[0-9a-f]{32}$/i.test(info.etag) && info.etag.toLowerCase() !== localMd5) {
    return {
      file: rel,
      ok: false,
      reason: `MD5 不一致 本地=${localMd5} 远端ETag=${info.etag}`,
    }
  }
  return { file: rel, ok: true, reason: 'OK' }
}

async function main() {
  if (!fs.existsSync(LOCAL)) {
    console.error(`本地目录不存在: ${LOCAL}`)
    return 2
  }
  let files = walk(LOCAL, [])
  if (limit > 0) files = files.slice(0, limit)
  if (!files.length) {
    console.error(`本地目录为空: ${LOCAL}`)
    return 2
  }

  let fail = 0
  let cursor = 0
  async function worker() {
    while (cursor < files.length) {
      const file = files[cursor++]
      const r = await check(file)
      if (r.ok) {
        console.log(`OK    ${r.file}`)
      } else {
        console.log(`FAIL  ${r.file}  ${r.reason}`)
        fail++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker))

  console.log(
    `DONE ok=${files.length - fail} failed=${fail} total=${files.length}`
  )
  return fail ? 1 : 0
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err)
    process.exit(2)
  })
