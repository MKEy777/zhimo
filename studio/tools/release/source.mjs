import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, lstatSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { files, digest } from './archive.mjs'

export function allowedSource(name) {
  if (/(^|\/)(\.local|\.runtime|node_modules|\.env[^/]*|\.git|dist|build)(\/|$)/i.test(name) ||
      name.includes('..') || name.includes(':') || name.includes('\\')) return false
  return /^(?:\.gitignore|LICENSE|README\.md|SECURITY\.md|PRIVACY\.md|CONTRIBUTING\.md|CHANGELOG\.md|index\.html|launch\.ps1|package(?:-lock)?\.json|tsconfig(?:\.server)?\.json|vite\.config\.ts)$/.test(name) ||
    /^(?:web|shared|server|tests)\/.+\.(?:tsx?|css)$/.test(name) ||
    /^skills\/.+\.md$/.test(name) ||
    /^tools\/codex\/[\w.-]+\.(?:mjs|ts)$/.test(name) ||
    /^tools\/(?:library|release)\/.+\.(?:mjs|d\.mts|py|json|txt|md|ps1)$/.test(name) ||
    /^launcher\/.+\.(?:cs|manifest|xml)$/.test(name) ||
    /^extensions\/qmd\/.+\.(?:mjs|js|json|md|txt)$/.test(name) ||
    /^public\/(?:ocr-test\.png|seal\.svg|model-provider-notices\.txt)$/.test(name) ||
    /^docs\/(?:licenses\/.+|release\/.+|试读卷来源|书组与恢复协议|P7-开发计划|P7-发行手册|P7-首用记录)\.(?:md|html|txt|json)$/.test(name)
}

export async function exportSource(root, destination, version, worktree) {
  const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8', windowsHide:true})
  const provenance = join(root, 'SOURCE.json')
  const meta = existsSync(provenance) ? JSON.parse(readFileSync(provenance,'utf8')) : null
  let names, commit
  if (meta) {
    if (meta.version !== version || !/^[a-f0-9]{40}$/.test(meta.commit)) throw Error('Invalid source provenance')
    commit = meta.commit
    names = Object.keys(meta.files)
    for (const path of names)
      if (!allowedSource(path) || await digest(join(root, path)) !== meta.files[path]) throw Error('Modified source archive')
  } else {
    commit = git('rev-parse','HEAD').trim()
    if (!worktree && git('status','--porcelain','--','.').trim()) throw Error('Commit Studio changes before release')
    names = git('ls-files','--cached','--others','--exclude-standard','-z','--','.').split('\0').filter(Boolean)
  }
  mkdirSync(destination,{recursive:true})
  for (const name of names.sort()) {
    if (!allowedSource(name)) {
      if (/^docs\/(?:P[456]-|examples\/|P7-验收|P8(?:\.\d+)?-)/.test(name)) continue
      throw Error('Review source allowlist: ' + name)
    }
    const file = join(root, name)
    if (!lstatSync(file).isFile()) throw Error('Unexpected source link')
    mkdirSync(dirname(join(destination,name)),{recursive:true})
    copyFileSync(file,join(destination,name))
  }
  const hashes = {}
  for (const name of files(destination)) hashes[name] = await digest(join(destination, name))
  writeFileSync(join(destination,'SOURCE.json'),JSON.stringify({version,commit,worktree:!!(worktree || meta?.worktree),files:hashes},null,2) + '\n')
  return commit
}
