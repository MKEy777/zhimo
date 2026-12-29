import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, rename, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { digest } from './archive.mjs'

// v24.22.0/SHASUMS256.txt.asc verified with Node release key
// C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C. Reverify upstream before changing.
const folder = 'node-v24.22.0-win-x64'
const zipHash = 'f9683a19877e12a9b167305c8db71040d812876359de21f0d2e97c3f321f80c3'
const exeHash = 'ba93f9a70bd86fce3ebbb39ec758501458453467aa92a34a0a3602d1e3fc2b9c'
export async function runtime(cache, destination) {
  await mkdir(cache, {recursive:true})
  await mkdir(destination, {recursive:true})
  const work = await mkdtemp(join(cache, 'runtime-'))
  const file = join(cache, folder + '.zip')
  const run = (tool, args) => execFileSync(tool, args, {windowsHide:true, stdio:'inherit'})
  if (!existsSync(file)) {
    const temp = join(work, 'download')
    run('curl.exe', ['--fail','--silent','--show-error','--location','--proto','=https','--retry','2',
      '--output', temp, 'https://nodejs.org/dist/v24.22.0/' + folder + '.zip'])
    if (await digest(temp) !== zipHash) throw Error('Node download checksum mismatch')
    await rename(temp, file)
  }
  if (await digest(file) !== zipHash) throw Error('Node archive checksum mismatch')
  run('tar.exe', ['-xf', file, '-C', work, folder + '/node.exe', folder + '/LICENSE'])
  if (await digest(join(work,folder,'node.exe')) !== exeHash) throw Error('Node binary checksum mismatch')
  for (const item of ['node.exe','LICENSE']) await copyFile(join(work, folder, item), join(destination, item))
  return { version:'24.22.0', sha256:exeHash, zipSha256:zipHash }
}
