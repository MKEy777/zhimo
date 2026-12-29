import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile, readFile, copyFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { archive, unpack } from './archive.mjs'
import { exportSource } from './source.mjs'

const root = fileURLToPath(new URL('../../',import.meta.url))
const p7 = join(root,'.runtime','p7')
const version = JSON.parse(await readFile(join(root,'package.json'),'utf8')).version
const option = process.argv.slice(2).find(arg=>!arg.startsWith('--')) ?? 'all'
const worktree = process.argv.includes('--worktree')
if (!['portable','source','qmd','audit','licenses','all'].includes(option)) throw Error('Unexpected release task')
if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '24')
  throw Error('Build with Windows x64 Node 24')
if (process.argv.includes('--final') && (version.includes('-') || worktree)) throw Error('Use a committed final version after acceptance')
const releases = join(p7,'releases')
await mkdir(releases,{recursive:true})
const output = await mkdtemp(join(releases,(worktree?'preview-':'')+version+'-'))
const job = await mkdtemp(join(await realpath(tmpdir()),'zm-'))
console.log('Release directory',output,'\nWorkspace',job)
const source = join(job,'source')
const env = {...process.env, ZHIMO_RELEASE_CACHE:resolve(process.env.ZHIMO_RELEASE_CACHE || join(p7,'cache')),
  ZHIMO_BUNDLE_INVENTORY:join(job,'browser.json')}
for (const key of Object.keys(env)) if (/^(?:NODE_OPTIONS|NODE_PATH|ZHIMO_(?!BUNDLE_INVENTORY|RELEASE_CACHE))/.test(key)) delete env[key]
process.env.ZHIMO_RELEASE_CACHE = env.ZHIMO_RELEASE_CACHE
const { auditTree } = await import('./audit.mjs')
const commit = await exportSource(root,source,version,worktree)
const metadata = JSON.parse(await readFile(join(source,'SOURCE.json'),'utf8'))
if (metadata.worktree && !worktree) throw Error('Preview source cannot produce a release')
const accepted = {}
const names = {portable:'知墨',qmd:'qmd',source:'知墨源码'}
const suffix = {portable:'windows-x64',qmd:'qmd-cpu-windows-x64',source:'source'}
async function pack(kind, from) {
  console.log('Validating',kind)
  const folder = names[kind]
  const filename = 'zhimo-'+version+'-'+suffix[kind]+'.zip'
  const zip = join(job,filename)
  const verified = join(job,'verify',folder)
  await archive(from,zip,folder)
  const stats = await unpack(zip,verified,folder,from)
  if (kind === 'portable' && (stats.compressed > 150*2**20 || stats.bytes > 450*2**20)) throw Error('Portable size over budget')
  await auditTree({target:verified,kind})
  if (option === 'all' || option === kind) {
    await copyFile(zip,join(output,filename))
    accepted[kind] = {filename,...stats}
  }
  console.log(kind,stats)
  return verified
}
const clean = await pack('source',source)
if (option !== 'source') {
  if (!process.env.npm_execpath || !existsSync(process.env.npm_execpath)) throw Error('Start via npm run release')
  const run = (...args)=>execFileSync(process.execPath,args,{cwd:clean,env,stdio:'inherit',windowsHide:true})
  run(process.env.npm_execpath,'ci','--ignore-scripts','--no-audit','--no-fund','--prefer-offline')
  run(process.env.npm_execpath,'run','build')
  run('tools/release/stage.mjs',job)
  for (const kind of ['qmd','portable']) {
    const target = join(job,names[kind])
    if (option === 'licenses') {
      for (const name of ['SBOM.cdx.json','THIRD-PARTY-NOTICES.txt']) await copyFile(join(target,name),join(output,kind+'-'+name))
    } else if (option === 'all' || option === 'audit' || option === kind) await pack(kind,target)
  }
}
await writeFile(join(output,'release.json'), JSON.stringify({version,commit,worktree,accepted},null,2)+'\n')
if (Object.keys(accepted).length) await writeFile(join(output,'SHA256SUMS.txt'),Object.values(accepted).map(a=>a.sha256+'  '+a.filename+'\n').join(''))
await writeFile(join(p7,'last-build.json'),JSON.stringify({job,output,version,commit,worktree,accepted},null,2)+'\n')
console.log('Verified',output)
