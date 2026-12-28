import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'

test('sample citations and concept labels reference exact source text', () => {
  const {group, sources} = sampleBundle()
  for (const citation of Object.values(group.citations)) {
    const source = sources.find(doc => doc.id === citation.sourceId)!
    assert.ok(source.blocks[citation.block].text.startsWith(citation.quote, citation.offset))
  }
  for (const block of group.chapters.flatMap(ch => ch.blocks)) {
    for (const term of block.terms) {
      assert.equal(group.concepts.find(c => c.id === term.ids[0])?.title, block.text.slice(term.from, term.to))
    }
  }
})

test('applying a single revision survives reloading and undo restores the source', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const url = '/api/groups/learning'
  const sample = sampleBundle()
  const chapterId = 'borrow'
  const [opening, , quoted] = sample.group.chapters[0].blocks
  const replacement = '先试试把刚才弹过的一段录下来。'
  const payload = {chapterId, blockId: opening.id, original: opening.text, replacement}
  const first = Fastify()
  registerReader(first, db, [sample])
  const post = (data: typeof payload) => first.inject({method:'POST',url:url+'/replace',payload:data})
  assert.equal((await post({...payload, blockId: quoted.id, original: quoted.text})).statusCode,409)
  assert.equal((await post(payload)).json().text,replacement)
  assert.equal((await post(payload)).statusCode,409)
  const progress = {chapterId, blockId: opening.id, offset:0, percent:12}
  await first.inject({method:'PUT',url:url+'/progress',payload:progress})
  await first.close()
  const second = Fastify()
  registerReader(second, db, [sampleBundle()])
  const group = (await second.inject(url)).json()
  assert.deepEqual(group.progress,progress)
  assert.equal(group.chapters[0].blocks[0].text,replacement)
  const undo = await second.inject({method:'POST',url:url+'/undo',payload:{chapterId,blockId:opening.id,original:replacement}})
  assert.deepEqual(undo.json(),opening)
  await second.close()
})

test('an edit keeps outer word anchors and may not replace a newly annotated source on reload', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const fixture = () => {
    const sample = sampleBundle()
    const block = sample.group.chapters[0].blocks[0]
    block.text = '先看解惑，再谈善假于物。'
    block.terms = [{from:2, to:4, ids:['solve']}, {from:7, to:11, ids:['use']}]
    return sample
  }
  const sample = fixture()
  const original = sample.group.chapters[0].blocks[0].text
  const first = Fastify()
  registerReader(first,db,[sample])
  const replace = (replacement:string) => first.inject({method:'POST',url:'/api/groups/learning/replace',
    payload:{chapterId:'borrow',blockId:'opening',original,replacement}})
  assert.equal((await replace(original)).statusCode,400)
  assert.equal((await replace('第一段\n第二段')).statusCode,400)
  const body = (await replace('先看解惑，再接着谈善假于物。')).json()
  assert.equal(body.terms.length,2)
  assert.deepEqual(body.terms[1],{from:9,to:13,ids:['use']})
  await first.close()
  const second = Fastify()
  const annotated = fixture()
  annotated.group.chapters[0].blocks[0].annotated = true
  registerReader(second,db,[annotated])
  const group = (await second.inject('/api/groups/learning')).json()
  assert.equal(group.chapters[0].blocks[0].text, original)
  assert.deepEqual(group.chapters[0].blocks[0].terms[1], {from:7,to:11,ids:['use']})
  await second.close()
})
