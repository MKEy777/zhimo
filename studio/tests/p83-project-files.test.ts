import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AgentProblem } from '../server/agent/problem.js'
import { prepareProjectFiles } from '../server/agent/project-files.js'

const SKILLS = ['close-reading', 'deep-distillation', 'knowledge-capture', 'light-research', 'reader-rewrite']

function sha256(body: Buffer) {
  return createHash('sha256').update(body).digest('hex')
}

async function tempProject(t: TestContext) {
  const root = await mkdtemp(join(await realpathTmp(), 'zhimo-p83-'))
  const project = join(root, 'project')
  await mkdir(project)
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  return { root, project }
}

async function realpathTmp() {
  const { realpath } = await import('node:fs/promises')
  return realpath(tmpdir())
}

async function listFiles(dir: string): Promise<string[]> {
  const found: string[] = []
  async function walk(current: string, prefix: string) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        found.push(`${rel} -> symlink`)
        continue
      }
      if (entry.isDirectory()) await walk(join(current, entry.name), rel)
      else found.push(rel)
    }
  }
  await walk(dir, '')
  return found.sort()
}

async function skillRels() {
  const rels: string[] = []
  for (const name of SKILLS) {
    rels.push(`skills/${name}/SKILL.md`)
    const ref = join(import.meta.dirname, '../skills', name, 'references')
    if (!existsSync(ref)) continue
    for (const file of (await readdir(ref)).sort()) {
      if (file.endsWith('.md')) rels.push(`skills/${name}/references/${file}`)
    }
  }
  return rels
}

async function manifestOf(project: string) {
  const body = await readFile(join(project, '.zhimo', 'manifest.json'), 'utf8')
  const parsed = JSON.parse(body) as { version: string, files: Record<string, { sha256: string }> }
  return parsed
}

function problem(error: unknown, status: number, pattern: RegExp) {
  assert.ok(error instanceof AgentProblem)
  assert.equal(error.status, status)
  assert.match(error.message, pattern)
  return true
}

test('初次写入工作边界、阅读角色、空白记忆、五类技能原文和升级清单，重复调用幂等', async t => {
  const { project } = await tempProject(t)
  const sourceSkill = join(import.meta.dirname, '../skills/close-reading/SKILL.md')
  const sourceBefore = await readFile(sourceSkill)
  await writeFile(join(project, 'notes.txt'), '用户自有文件\n')
  const first = await prepareProjectFiles(project)
  const second = await prepareProjectFiles(project)
  assert.deepEqual(second, first)
  assert.deepEqual(first.customized, [])
  assert.match(first.version, /^[a-f0-9]{64}$/)
  assert.match(first.instructions, /原著是材料/)
  assert.match(first.instructions, /证据以工具回执为准/)
  assert.match(first.instructions, /禁用外部工具/)
  assert.match(first.instructions, /阅读角色/)
  const agents = await readFile(join(project, 'AGENTS.md'), 'utf8')
  const soul = await readFile(join(project, 'SOUL.md'), 'utf8')
  assert.equal(first.instructions, `${agents}\n${soul}`)
  assert.equal((await readFile(join(project, 'MEMORY.md'))).length, 0)
  assert.equal(await readFile(join(project, 'notes.txt'), 'utf8'), '用户自有文件\n')
  assert.deepEqual(await readFile(sourceSkill), sourceBefore)

  const rels = await skillRels()
  assert.deepEqual(await listFiles(project), ['.zhimo/manifest.json', 'AGENTS.md', 'MEMORY.md', 'SOUL.md', 'notes.txt', ...rels].sort())
  for (const rel of rels) {
    const source = join(import.meta.dirname, '../skills', ...rel.slice('skills/'.length).split('/'))
    assert.deepEqual(await readFile(join(project, ...rel.split('/'))), await readFile(source))
    assert.equal(first.instructions.includes((await readFile(source, 'utf8')).slice(0, 80)), false)
  }
  const manifest = await manifestOf(project)
  assert.equal(manifest.version, first.version)
  const managed = ['AGENTS.md', 'SOUL.md', 'MEMORY.md', ...rels]
  assert.deepEqual(Object.keys(manifest.files).sort(), [...managed].sort())
  for (const rel of managed) {
    assert.equal(manifest.files[rel]?.sha256, sha256(await readFile(join(project, ...rel.split('/')))))
  }
  assert.equal(existsSync(join(project, '.zhimo', 'prepare.lock')), false)
  const skillLine = (await readFile(join(project, 'skills/reader-rewrite/SKILL.md'), 'utf8')).split('\n').find(line => line.includes('propose_rewrite'))
  assert.ok(skillLine && skillLine.length > 20)
  assert.equal(first.instructions.includes(skillLine), false)
})

test('并发初始化结果一致，已有自定义内容只保留一份', async t => {
  const { project } = await tempProject(t)
  await writeFile(join(project, 'AGENTS.md'), '自定义边界\n')
  const results = await Promise.all(Array.from({ length: 8 }, () => prepareProjectFiles(project)))
  for (const result of results) assert.deepEqual(result, results[0])
  assert.deepEqual(results[0]?.customized, ['AGENTS.md'])
  assert.equal(await readFile(join(project, 'AGENTS.md'), 'utf8'), '自定义边界\n')
  assert.doesNotMatch(results[0]!.instructions, /自定义边界/)
  assert.equal((await listFiles(project)).filter(rel => rel.includes('symlink') || rel.startsWith('.zhimo/.tmp-') || rel.endsWith('prepare.lock')).length, 0)
  const manifest = await manifestOf(project)
  assert.equal(manifest.files['AGENTS.md'], undefined)
  assert.equal(manifest.files['SOUL.md']?.sha256, sha256(await readFile(join(project, 'SOUL.md'))))
})

test('升级只覆盖未修改文件，开发者指令不读取用户改写、技能全文或记忆', async t => {
  const { root, project } = await tempProject(t)
  await writeFile(join(root, 'SOUL.md'), '根目录角色标记 PARENT-SOUL-7f3a\n')
  const first = await prepareProjectFiles(project)
  const builtinSoul = await readFile(join(project, 'SOUL.md'))
  const skillRel = 'skills/reader-rewrite/SKILL.md'
  const recordedSkill = (await manifestOf(project)).files[skillRel]?.sha256
  assert.equal(recordedSkill, sha256(await readFile(join(project, ...skillRel.split('/')))))
  const oldSoul = '旧的阅读角色\n'
  const manifest = await manifestOf(project)
  manifest.version = 'old-version'
  manifest.files['SOUL.md'] = { sha256: sha256(Buffer.from(oldSoul)) }
  await writeFile(join(project, '.zhimo', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(project, 'SOUL.md'), oldSoul)
  await writeFile(join(project, ...skillRel.split('/')), '用户改过的技能\n')
  await writeFile(join(project, 'MEMORY.md'), '秘密记忆标记 MEM-9c2e\n')

  const second = await prepareProjectFiles(project)
  assert.equal(second.instructions, first.instructions)
  assert.equal(second.version, first.version)
  assert.deepEqual(second.customized, ['MEMORY.md', skillRel])
  assert.deepEqual(await readFile(join(project, 'SOUL.md')), builtinSoul)
  assert.equal(await readFile(join(project, ...skillRel.split('/')), 'utf8'), '用户改过的技能\n')
  assert.equal(await readFile(join(project, 'MEMORY.md'), 'utf8'), '秘密记忆标记 MEM-9c2e\n')
  assert.doesNotMatch(second.instructions, /PARENT-SOUL-7f3a|用户改过的技能|MEM-9c2e|旧的阅读角色/)
  const next = await manifestOf(project)
  assert.equal(next.version, first.version)
  assert.equal(next.files['SOUL.md']?.sha256, sha256(builtinSoul))
  assert.equal(next.files[skillRel]?.sha256, recordedSkill)
  assert.equal(next.files['MEMORY.md']?.sha256, sha256(Buffer.alloc(0)))

  await rm(join(project, 'MEMORY.md'))
  const restored = await prepareProjectFiles(project)
  assert.equal((await readFile(join(project, 'MEMORY.md'))).length, 0)
  assert.deepEqual(restored.customized, [skillRel])
  const big = Buffer.alloc(1_048_577, 0x61)
  await writeFile(join(project, 'MEMORY.md'), big)
  const kept = await prepareProjectFiles(project)
  assert.ok(kept.customized.includes('MEMORY.md'))
  assert.equal((await lstat(join(project, 'MEMORY.md'))).size, big.length)
  assert.ok(kept.instructions.length < 8_000)
  assert.equal(kept.instructions, first.instructions)
})

test('拒绝软链、越界和非普通文件，损坏的清单不会覆盖已有文件', async t => {
  const { root, project } = await tempProject(t)
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'marker.txt'), 'keep')
  await symlink(outside, join(project, 'skills'), 'junction')
  await assert.rejects(() => prepareProjectFiles(project), (error: unknown) => problem(error, 409, /软链|越出/))
  assert.deepEqual(await readdir(outside), ['marker.txt'])
  assert.equal(existsSync(join(project, 'AGENTS.md')), false)
  assert.equal(existsSync(join(project, '.zhimo')), false)
  await rm(join(project, 'skills'))

  await mkdir(join(project, 'AGENTS.md'))
  await assert.rejects(() => prepareProjectFiles(project), (error: unknown) => problem(error, 409, /非普通文件/))
  assert.equal((await lstat(join(project, 'AGENTS.md'))).isDirectory(), true)
  await rm(join(project, 'AGENTS.md'), { recursive: true })

  await writeFile(join(project, 'skills'), 'not a directory')
  await assert.rejects(() => prepareProjectFiles(project), (error: unknown) => problem(error, 409, /非普通文件/))
  assert.equal(await readFile(join(project, 'skills'), 'utf8'), 'not a directory')
  await rm(join(project, 'skills'))

  const linked = join(root, 'linked')
  await symlink(project, linked, 'junction')
  await assert.rejects(() => prepareProjectFiles(linked), (error: unknown) => problem(error, 409, /软链/))
  assert.equal(existsSync(join(project, 'AGENTS.md')), false)
  await rm(linked)

  await mkdir(join(project, '.zhimo'))
  await writeFile(join(project, '.zhimo', 'manifest.json'), '{')
  await writeFile(join(project, 'SOUL.md'), '保留角色\n')
  await assert.rejects(() => prepareProjectFiles(project), (error: unknown) => problem(error, 409, /升级清单/))
  assert.equal(await readFile(join(project, 'SOUL.md'), 'utf8'), '保留角色\n')
  assert.equal(await readFile(join(project, '.zhimo', 'manifest.json'), 'utf8'), '{')
  assert.equal(existsSync(join(project, 'AGENTS.md')), false)
  await rm(join(project, '.zhimo'), { recursive: true })
  await rm(join(project, 'SOUL.md'))

  await prepareProjectFiles(project)
  const before = await readFile(join(project, '.zhimo', 'manifest.json'))
  await rm(join(project, 'skills', 'close-reading'), { recursive: true })
  await symlink(outside, join(project, 'skills', 'close-reading'), 'junction')
  await assert.rejects(() => prepareProjectFiles(project), (error: unknown) => problem(error, 409, /软链|越出/))
  assert.equal(await readFile(join(outside, 'marker.txt'), 'utf8'), 'keep')
  assert.equal(existsSync(join(outside, 'SKILL.md')), false)
  assert.deepEqual(await readFile(join(project, '.zhimo', 'manifest.json')), before)
  await rm(join(project, 'skills', 'close-reading'))
})

test('项目目录必须是已存在的真实目录', async t => {
  const { root, project } = await tempProject(t)
  const file = join(root, 'file')
  await writeFile(file, 'x')
  await assert.rejects(() => prepareProjectFiles(file), (error: unknown) => problem(error, 422, /项目目录无效/))
  await assert.rejects(() => prepareProjectFiles(join(root, 'missing')), (error: unknown) => problem(error, 422, /项目目录无效/))
  assert.equal(existsSync(join(project, 'AGENTS.md')), false)
})
