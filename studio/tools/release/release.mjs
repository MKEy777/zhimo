import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile, readFile, copyFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { archive, digest, unpack } from './archive.mjs'
import { exportSource } from './source.mjs'
import { writeInventory } from './inventory.mjs'
import { promote, recordChecks, writeManifest } from './acceptance.mjs'

const root = fileURLToPath(new URL('../../',import.meta.url))
const p7 = join(root,'.runtime','p7')
const version = JSON.parse(await readFile(join(root,'package.json'),'utf8')).version
const { values, positionals } = parseArgs({
  options: {
    worktree: { type: 'boolean' }, final: { type: 'boolean' }, verify: { type: 'boolean' }, live: { type: 'boolean' },
    previous: { type: 'string' }, candidate: { type: 'string' }, evidence: { type: 'string' },
  },
  allowPositionals: true,
})
const [option = 'all'] = positionals
const worktree = values.worktree ?? false
if (values.live && (worktree || option !== 'rc' || !values.verify || values.final))
  throw Error('Use --live only with release:rc -- --verify on a committed candidate')
if (positionals.length > 1 || !['portable','source','qmd','audit','licenses','all','rc'].includes(option)) throw Error('Unexpected release task')
if (option === 'rc' && !/^\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(version)) throw Error('Set a release candidate version, such as 1.0.0-rc.2')
if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '24')
  throw Error('Build with Windows x64 Node 24')
if (values.final) {
  if (version.includes('-') || worktree || option !== 'all' || !values.candidate || !values.evidence || values.verify || values.previous)
    throw Error('Use --final --candidate <verified directory> --evidence <acceptance directory> with an accepted final version')
  const promoted = await promote({ candidate: resolve(values.candidate), evidence: resolve(values.evidence),
    version, destination: join(p7, 'releases') })
  console.log('Verified final release', promoted)
  process.exit(0)
}
if (values.candidate || values.evidence) throw Error('Only --final takes --candidate and --evidence')
const all = option === 'all' || option === 'rc'
const verify = values.verify || (option === 'all' && !worktree)
if (verify && !all || values.previous && !verify) throw Error('Use --verify with the complete package set')
const releases = join(p7, worktree ? 'previews' : version.includes('-') ? 'releases' : 'candidates')
const job = await mkdtemp(join(await realpath(tmpdir()),'zm-'))
console.log('Workspace',job)
const source = join(job,'source')
const env = {...process.env, ZHIMO_RELEASE_CACHE:resolve(process.env.ZHIMO_RELEASE_CACHE || join(p7,'cache')),
  ZHIMO_BUNDLE_INVENTORY:join(job,'browser.json')}
for (const key of Object.keys(env)) if (/^(?:NODE_OPTIONS|NODE_PATH|ZHIMO_(?!BUNDLE_INVENTORY|RELEASE_CACHE))/.test(key)) delete env[key]
process.env.ZHIMO_RELEASE_CACHE = env.ZHIMO_RELEASE_CACHE
const { auditTree } = await import('./audit.mjs')
const commit = await exportSource(root,source,version,worktree)
const metadata = JSON.parse(await readFile(join(source,'SOURCE.json'),'utf8'))
if (metadata.worktree && !worktree) throw Error('Preview source cannot produce a release')
await mkdir(releases,{recursive:true})
const output = await mkdtemp(join(releases,(worktree?'preview-':'')+version+'-'))
console.log('Release directory',output)
const accepted = {}
const inventories = {}
const names = {portable:'知墨',qmd:'qmd',source:'知墨源码'}
const suffix = {portable:'windows-x64',qmd:'qmd-cpu-windows-x64',source:'source'}
async function pack(kind, from) {
  console.log('Validating',kind)
  const folder = names[kind]
  const filename = 'zhimo-'+version+(worktree?'-preview':'')+'-'+suffix[kind]+'.zip'
  const zip = join(job,filename)
  const verified = join(job,'verify',folder)
  await archive(from,zip,folder)
  const stats = await unpack(zip,verified,folder,from)
  if (kind === 'portable' && (stats.compressed > 150*2**20 || stats.bytes > 450*2**20)) throw Error('Portable size over budget')
  await auditTree({target:verified,kind})
  if (all || option === kind) {
    inventories[kind] = await writeInventory({target:verified,kind,output,version,commit,worktree,stats})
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
    } else if (all || option === 'audit' || option === kind) await pack(kind,target)
  }
}
const portableInventorySha256 = accepted.portable &&
  await digest(join(job, 'verify', '知墨', '程序', 'licenses', 'FILE-INVENTORY.json'))
const release = { version, commit, worktree, accepted, inventories, portableInventorySha256 }
await writeManifest(output, release)
const build = { job, output, ...release }
if (all) await writeFile(join(p7,worktree?'last-preview.json':'last-build.json'),JSON.stringify(build,null,2)+'\n')
console.log('Verified',output)
if (verify) await recordChecks({ root, build, previous: values.previous && resolve(values.previous), env, includeLive: values.live })
