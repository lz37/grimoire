#!/usr/bin/env node
// 构建前校验：wasm-bindgen CLI 必须与 Cargo.lock 里的 crate 完全一致；CLI 只由 flake pin 提供。

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const crateName = 'wasm-bindgen'
const lockPath = join(dirname(dirname(fileURLToPath(import.meta.url))), 'Cargo.lock')

function fail(message: string, hints: readonly string[] = []): never {
  console.error(`wasm-toolchain: ${message}`)
  for (const hint of hints) console.error(`hint: ${hint}`)
  process.exit(1)
}

function readCrateVersions(lockText: string): string[] {
  const versions: string[] = []
  for (const block of lockText.split('[[package]]').slice(1)) {
    const name = /^name = "([^"]+)"$/m.exec(block)?.[1]
    if (name !== crateName) continue
    const version = /^version = "([^"]+)"$/m.exec(block)?.[1]
    if (version === undefined) fail(`${lockPath} 的 ${crateName} 块缺少 version`)
    versions.push(version)
  }
  return versions
}

let lockText: string
try {
  lockText = readFileSync(lockPath, 'utf8')
} catch (error) {
  fail(`无法读取 ${lockPath}：${error instanceof Error ? error.message : String(error)}`)
}

const versions = readCrateVersions(lockText)
if (versions.length === 0) fail(`${lockPath} 没有 ${crateName} crate`)
if (versions.length > 1) fail(`${lockPath} 含多个 ${crateName} 版本：${versions.join(', ')}`)
const expected = versions[0]

const result = spawnSync(crateName, ['--version'], { encoding: 'utf8' })
if (result.error) {
  const missing = 'code' in result.error && result.error.code === 'ENOENT'
  fail(`无法执行 ${crateName} --version：${result.error.message}`, [
    missing
      ? '进入 nix develop/devenv；不要手工 cargo install'
      : '检查 flake 提供的 wasm-bindgen-cli',
  ])
}
if (result.status !== 0) {
  fail(`${crateName} --version 退出码 ${String(result.status)}：${result.stderr.trim()}`)
}

const output = result.stdout.trim()
const parsed = /^wasm-bindgen (\S+)$/.exec(output)
if (parsed === null) fail(`无法解析 CLI 版本输出：${JSON.stringify(output)}`)
const actual = parsed[1]
if (actual !== expected) {
  fail(`CLI ${actual} 与 Cargo.lock ${expected} 不一致`, [
    '使用 flake pin 的 wasm-bindgen-cli，并让 WASM adapter 依赖同一 crate 版本',
  ])
}

console.log(`${crateName} 工具链一致：CLI ${actual} = Cargo.lock ${expected}`)
