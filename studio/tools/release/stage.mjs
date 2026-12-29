import { execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { files, digest } from './archive.mjs'
import { runtime } from './runtime.mjs'
import { startup } from './startup.mjs'
import { serverPackages, browserPackages } from './packages.mjs'
import { qmdPackageLocations, stageQmd } from './qmd.mjs'
import { writeLicenses } from './licenses.mjs'

const sourceRoot = process.cwd()
const job = resolve(process.argv[2])
const portable = join(job, '知墨')
const program = join(portable, '程序')
const qmd = join(job, 'qmd')
const trustPath = join(program,'qmd-trust.json')
const json = async name => JSON.parse(await readFile(name,'utf8'))
const write = (name, data) => writeFile(name,JSON.stringify(data,null,2)+'\n')
const { version, commit, worktree } = await json('SOURCE.json')
const about = { version, commit, sourceRoot }
await mkdir(program, {recursive:true})
await mkdir(qmd)
console.log('Staging QMD')
await stageQmd({target:qmd,trustPath,version,sourceRoot})
const locations = await qmdPackageLocations(sourceRoot)
const extensionPackages = [...locations.keys()].sort().map(path => join(qmd,path))
await writeLicenses({ target:qmd,kind:'qmd',...about,packages:extensionPackages })
const trust = await json(trustPath)
for (const name of files(qmd)) {
  const hash = await digest(join(qmd,name))
  if (trust.files[name] && trust.files[name] !== hash) throw Error('QMD content changed after staging')
  trust.files[name] = hash
}
await write(trustPath, trust)
console.log('Staging portable reader')
const node = await runtime(process.env.ZHIMO_RELEASE_CACHE, join(program,'runtime'))
execFileSync(process.execPath,['tools/release/launcher.mjs',join(portable,'知墨.exe')],{windowsHide:true,stdio:'inherit'})
for (const name of ['dist','build','skills','package.json']) await cp(name,join(program,name),{recursive:true})
for (const name of ['使用说明.html','隐私说明.html']) await cp(join('docs/release',name),join(portable,name))
await cp('LICENSE',join(portable,'LICENSE'))
await cp('CHANGELOG.md',join(portable,'更新记录.md'))
await mkdir(join(portable,'扩展'))
await writeFile(join(portable,'扩展','安装说明.txt'),'可将匹配版本的可选 qmd 文件夹解压到这里。安装后应存在 扩展/qmd/manifest.json。详见使用说明。\r\n')
const packages = await serverPackages(sourceRoot,program)
await startup(program)
const browser = browserPackages(sourceRoot,process.env.ZHIMO_BUNDLE_INVENTORY)
const manifest = { app:'zhimo-studio',version,commit,worktree,platform:'win32',arch:'x64',node,
  lockSha256:await digest('package-lock.json'),launcherSha256:await digest(join(portable,'知墨.exe')),
  qmd:{version:trust.version,trustSha256:await digest(trustPath)},serverPackages:packages.length,browserPackages:browser.length }
await write(join(program,'manifest.json'),manifest)
await write(join(portable,'版本信息.json'),manifest)
await writeLicenses({ target:portable,kind:'portable',...about,packages:[...packages,...browser] })
console.log('Staged',JSON.stringify(manifest))
