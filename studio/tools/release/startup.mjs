import { build } from 'esbuild'
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { join, relative, dirname } from 'node:path'

// A shared ESM entry reduces small file reads during cold startup.
// Bundle the model SDKs that Pi loads eagerly. Native modules and worker entries
// still resolve from the normal package tree.
export async function startup(root) {
  const server = join(root,'build','server')
  const targets = ['fastify','@fastify/static','@earendil-works/pi-coding-agent','@earendil-works/pi-ai',
    '@earendil-works/pi-ai/api/openai-completions','@earendil-works/pi-schema','opencc-js','opencc-js/t2cn','katex','zod','yauzl','prosemirror-transform','jsonrepair']
  const entry = join(server,'startup.js')
  const modules = new Map()
  const edits = []
  for (const name of await readdir(server,{recursive:true})) {
    if (!name.endsWith('.js') || name === 'startup.js') continue
    const file = join(server,name)
    const code = await readFile(file,'utf8')
    const edited = code.replace(/^import (.+?) from '([^']+)';/gm, (whole,binding,dep)=>{
      if (!targets.includes(dep)) return whole
      const spec = binding.startsWith('{') ? binding : '{ default as ' + binding + ' }'
      const names = modules.get(dep) ?? new Set()
      for (const key of spec.slice(1,-1).split(',')) names.add(key.trim())
      modules.set(dep,names)
      const rel = relative(dirname(file),entry).replaceAll('\\','/')
      return 'import ' + (binding.startsWith('{') ? binding : '{ '+binding+' }') +
        " from '" + (rel.startsWith('.') ? rel : './' + rel) + "';"
    })
    if (code !== edited) edits.push([file,edited])
  }
  const contents = [...modules].map(([dep,names])=>'export { '+[...names].join(', ')+' } from '+JSON.stringify(dep)).join('\n')
  const result = await build({
    stdin:{contents,resolveDir:root},absWorkingDir:root,outfile:entry,write:false,platform:'node',
    // Keep source columns within the scanner's input window for exact catalog checks.
    format:'esm',target:'node24',bundle:true,legalComments:'inline',minifyWhitespace:true,lineLimit:1000,
    banner:{js:"import{createRequire as zmRequire}from'node:module';const require=zmRequire(import.meta.url);"},
    external:[
      '@napi-rs/*', '@aws-sdk/*', 'jiti', '@mariozechner/clipboard', '@silvia-odwyer/photon-node',
      'quickjs-wasi', 'pino', 'thread-stream', '@fastify/send', 'fast-json-stringify', 'ajv', 'ajv-formats',
    ],
    plugins:[{name:'package-location',setup(plugin){
      plugin.onLoad({filter:/[\\/]@earendil-works[\\/].*\.js$/}, async ({path})=>{
        const js = await readFile(path,'utf8')
        if (!js.includes('import.meta.url')) return
        const location = JSON.stringify(relative(server,path).replaceAll('\\','/'))
        return {contents:js.replaceAll('import.meta.url','new URL('+location+',import.meta.url).href'),loader:'js'}
      })
    }}],
  })
  await writeFile(entry,result.outputFiles[0].contents)
  for (const [name,code] of edits) await writeFile(name,code)
}
