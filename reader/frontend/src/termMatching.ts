import type { Block, Doc, Library, Place } from './model'

type Alias = { terms: Doc[]; concepts: string[] }

export function automaticTermBooks(lib:Library, doc:Doc): ReadonlySet<string> | undefined {
  if (doc.kind!=='book' && doc.kind!=='chapter' && doc.kind!=='concept') return
  const {termBooks,scopes}=aliasIndex(lib)
  if (!scopes.has(doc)) {
    const topics=doc.kind==='chapter' ? (doc.concepts || []).map(id=>lib.docs[id]).filter(Boolean) : []
    const books=new Set(doc.kind==='book' ? doc.book ? [doc.book] : [] : [
      ...doc.books || [],
      ...doc.sources?.map(source=>source.book) || [],
      ...doc.terms?.map(id=>lib.docs[id]?.book).filter(book=>book!==undefined) || [],
      ...topics.flatMap(topic=>topic.sources?.map(source=>source.book) || []),
    ])
    scopes.set(doc,[...books].some(book=>termBooks.has(book)) ? books : undefined)
  }
  return scopes.get(doc)
}

export function termSubheading(doc:Doc, block:Block) {
  return doc.kind==='book' && block.kind==='p' && block.text.length<100 && /^[1-4]．\s*\p{Script=Han}/u.test(block.text)
}

const aliasesByLibrary = new WeakMap<Library,ReturnType<typeof buildAliasIndex>>()
const escapePattern = (s:string) => s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
const latinWord = '[\\p{Script=Latin}\\p{Nd}\\p{M}_]'
const latinChar = new RegExp(latinWord,'u')

function aliasPattern(aliases:string[]) {
  const parts=aliases.sort((a,b)=>b.length-a.length).map(alias=>
    (latinChar.test(alias[0]) ? `(?<!${latinWord})` : '')+escapePattern(alias)+
    (latinChar.test(alias.at(-1)!) ? `(?!${latinWord})` : ''))
  return new RegExp(parts.join('|') || '(?!)','giu')
}

function buildAliasIndex(lib:Library) {
  const entries=new Map<string,Alias>()
  const termBooks=new Set<string>()
  for (const doc of Object.values(lib.docs)) {
    if (doc.kind==='term' && doc.book) termBooks.add(doc.book)
    const title=doc.title.trim().toLowerCase()
    const names=new Set((doc.aliases || []).map(alias=>alias.trim().toLowerCase()))
    if (doc.kind==='concept' || doc.kind==='term') names.add(title)
    for (const name of names) {
      if (name.length<2 || name.length>50) continue
      // Short Chinese synonyms are still searchable. In prose, prefer their headwords.
      if (doc.kind==='term' && (lookupOnly.has(title) || lookupOnly.has(name) ||
          (name!==title && /^\p{Script=Han}{2}$/u.test(name)))) continue
      const entry=entries.get(name) || {terms:[],concepts:[]}
      if (doc.kind==='term') entry.terms.push(doc)
      else entry.concepts.push(doc.id)
      entries.set(name,entry)
    }
  }
  const authors=new Map<string,Set<string>>()
  const titles=new Map<string,Set<string>>()
  const sections=new Map<string,Set<string>>()
  const add=(map:Map<string,Set<string>>, name:string, id:string)=>{
    const books=map.get(name) || new Set<string>()
    books.add(id)
    map.set(name,books)
  }
  for(const book of lib.books) {
    for(const author of book.author?.split('、') || []) if (author) add(authors,author,book.id)
    const [title,suffix]=book.title.split(' · ')
    const titleParts=title.match(/^(《[^》]+》)(.+)$/u)
    add(titles,titleParts?.[1] || `《${title}》`,book.id)
    if (suffix) add(titles,`《${book.title}》`,book.id)
    for(const short of titleParts?.[2].split('与') || []) {
      add(sections,short,book.id)
      add(titles,`《${short}》`,book.id)
    }
    for(const id of book.docs || []) {
      const volume=lib.docs[id]?.title.split(' · ')[1]
      if (volume && /^第[一二三四五六七八九十]+卷$/u.test(volume)) {
        add(sections,volume,book.id)
        add(sections,volume.replace('卷','册'),book.id)
      }
    }
  }
  const keys=(...maps:Map<string,Set<string>>[])=>[...new Set(maps.flatMap(map=>[...map.keys()]))]
    .sort((a,b)=>b.length-a.length).map(escapePattern).join('|') || '(?!)'
  const sourcePattern=new RegExp(keys(titles,authors,sections),'gu')
  const titlePattern=new RegExp(keys(titles),'gu')
  return {entries,termBooks,scopes:new WeakMap<Doc,ReadonlySet<string>|undefined>(),patterns:new Map<string,RegExp>(),
    authors,titles,sections,sourcePattern,titlePattern}
}

function aliasIndex(lib:Library) {
  let index=aliasesByLibrary.get(lib)
  if (!index) {
    index=buildAliasIndex(lib)
    aliasesByLibrary.set(lib,index)
  }
  return index
}

export type TextRun = { from:number; to:number; link?:HTMLAnchorElement }
type Match = { from:number; to:number; label:string; entry:Alias }

function matchesIn(text:string, run:TextRun, pattern:RegExp, entries:Map<string,Alias>): Match[] {
  const matches:Match[]=[]
  for(const match of text.slice(run.from,run.to).matchAll(pattern)) {
    const from=run.from+match.index
    const to=from+match[0].length
    const label=match[0]
    if (/^[资資]本$/u.test(label) && /^(?:[家论論]|主[义義])/u.test(text.slice(to,to+2))) continue
    matches.push({from,to,label,entry:entries.get(label.toLowerCase())!})
  }
  return matches
}

export function quoteOffset(text:string, {quote,offset,nth=0}:Pick<Place,'quote'|'offset'|'nth'>) {
  if (!quote) return -1
  if (offset!==undefined && text.startsWith(quote,offset)) return offset
  let from=-1
  for(let n=0;n<=nth;n++) {
    from=text.indexOf(quote,from+1)
    if (from===-1) break
  }
  return from
}

type BookCue = {from:number;to:number;books:Set<string>}

function sharedBooks(cues:BookCue[]) {
  if (!cues.length) return
  const books=[...cues[0].books].filter(book=>cues.every(cue=>cue.books.has(book)))
  return books.length ? new Set(books) : undefined
}

const comparison = /两边|两者|双方|分别|各自|两种|两套|一边|相比/u
const lookupOnly = new Set(['需要','生产','社会','个人','具体','抽象'])
const contextRequired = new Set(['效用','饱和','稀缺','剩余价值','资本','劳动','市场','价格','利息','地租','利润','成本','工资','交换','生产关系'])
const sentenceEnd = /[。？！；!?;\n]/u
const citedQuote = /(?:「[^」]*」|“[^”]*”|『[^』]*』)\s*[（(][^）)\n]{1,100}[）)]/gu

function sourceCues(text:string, index:ReturnType<typeof buildAliasIndex>, scope:ReadonlySet<string>) {
  const cues:BookCue[]=[]
  for(const match of text.matchAll(index.sourcePattern)) {
    const label=match[0], from=match.index, to=from+label.length
    const source=index.titles.get(label) || index.authors.get(label)
    if (source) {
      cues.push({from,to,books:source})
      continue
    }
    const books=index.sections.get(label)!
    if (label==='序言' || label==='导言') {
      if (![...books].some(book=>scope.has(book)) || /[版篇]/u.test(text[from-1] || '') ||
          !/^[）)第里指出把认说：的]/u.test(text.slice(to))) continue
    }
    const previous=cues.at(-1)
    if (previous && /^(?:的|\s)*$/u.test(text.slice(previous.to,from)) &&
        ![...books].some(book=>previous.books.has(book))) continue
    cues.push({from,to,books})
  }
  return cues
}

function chooseBooks(cues:BookCue[], scope:ReadonlySet<string>, termBooks:Set<string>) {
  const books=sharedBooks(cues)
  if (!books || books.size===1) return books
  const inScope=[...books].filter(book=>scope.has(book))
  if (inScope.length) return new Set(inScope)
  const listed=[...books].filter(book=>termBooks.has(book))
  return listed.length ? new Set(listed) : books
}

function contextBooks(text:string, at:Match, sources:BookCue[], citations:BookCue[], vocabulary:BookCue[],
  scope:ReadonlySet<string>, termBooks:Set<string>) {
  const cited=citations.find(cue=>cue.from<=at.from && cue.to>=at.to)
  if (cited) return cited.books
  const left=text.slice(0,at.from)
  const right=text.slice(at.to)
  const sentenceStart=at.from-left.split(sentenceEnd).at(-1)!.length
  const tail=right.search(sentenceEnd)
  const end=tail===-1 ? text.length : at.to+tail
  const clauseStart=1+Math.max(sentenceStart-1,left.lastIndexOf('，'),left.lastIndexOf('、'))
  const clause=text.slice(clauseStart,at.from)
  const inClause=sources.filter(cue=>cue.from>=clauseStart && cue.to<=at.from)
  const rowStart=1+left.lastIndexOf('\n')
  if (inClause.length) {
    const local=sharedBooks(inClause)
    if (local?.size && local.size>1) {
      const prior=sources.findLast(cue=>cue.from>=rowStart && cue.to<=clauseStart)
      if (prior?.books.size===1 && [...prior.books].some(book=>local.has(book))) return prior.books
    }
    if (!local && inClause.length>1) {
      const latest=inClause.at(-1)!, prior=inClause.at(-2)!
      if (/^(?:(?:中|所说|所谓|所指)?的|认为|讨论)\s*$/u.test(text.slice(latest.to,at.from)) &&
          !/^\s*(?:和|与|及|或)\s*$/u.test(text.slice(prior.to,latest.from))) {
        return chooseBooks([latest],scope,termBooks)
      }
    }
    return chooseBooks(inClause,scope,termBooks)
  }
  const qualified=sources.find(cue=>cue.from>=at.to && cue.to<=end &&
    /^(?:一词)?(?:在|按|据|对|依照)\s*$/u.test(text.slice(at.to,cue.from)))
  if (qualified) return chooseBooks([qualified],scope,termBooks)
  if (comparison.test(clause) || comparison.test(text.slice(sentenceStart,end))) return
  const previous=sources.findLast(cue=>cue.from>=rowStart && cue.to<=at.from)
  const distinctive=vocabulary.filter(cue=>cue.from>=sentenceStart && cue.to<=end)
  if (previous && previous.from>=sentenceStart) return chooseBooks([previous],scope,termBooks)
  return sharedBooks(distinctive) || (previous ? chooseBooks([previous],scope,termBooks) : undefined)
}

function citationCovers(term:Doc, doc:Doc, block:Block, text:string, match:Match) {
  return term.citations?.some(citation=>{
    if (citation.doc!==doc.id || citation.i!==block.i) return false
    const offset=quoteOffset(text,citation)
    return offset>=0 && offset<=match.from && offset+citation.quote.length>=match.to
  })
}

export type TermSeen = { terms:Set<string>; concepts:Set<string> }
export type TermMark = {from:number;to:number;label:string;ids:string[];kind:'term'|'concept'}

export function matchAnnotations(lib:Library, doc:Doc, block:Block, text:string, runs:TextRun[], seen:TermSeen,
  allowed:ReadonlySet<string>|undefined, notes:ReadonlyArray<{from:number;to:number}>=[]) {
  const index=aliasIndex(lib)
  const {entries,patterns,termBooks,titlePattern}=index
  const sources=allowed && !doc.book ? sourceCues(text,index,allowed) : []
  const active=new Set([...allowed || [],...sources.flatMap(cue=>[...cue.books])].filter(book=>termBooks.has(book)))
  const key=[...active].sort().join(',')
  let pattern=patterns.get(key)
  if (!pattern) {
    pattern=aliasPattern([...entries].filter(([,entry])=>entry.concepts.length || entry.terms.some(term=>
      term.book && active.has(term.book))).map(([name])=>name))
    patterns.set(key,pattern)
  }
  const titles=allowed ? [...text.matchAll(titlePattern)].map(match=>({from:match.index,to:match.index+match[0].length})) : []
  const automatic=runs.map(run=>run.link ? [] : matchesIn(text,run,pattern,entries)
    .filter(match=>!titles.some(title=>title.from<match.to && title.to>match.from)))
  const citations:BookCue[]=[]
  const vocabulary:BookCue[]=[]
  if (allowed && !doc.book) {
    for(const quote of text.matchAll(citedQuote)) {
      const from=quote.index
      const to=from+quote[0].search(/[」”』]\s*[（(]/u)+1
      const books=chooseBooks(sources.filter(cue=>cue.from>=to && cue.to<=from+quote[0].length),allowed,termBooks)
      if (books) citations.push({books,from,to})
    }
    for(const match of automatic.flat()) {
      if (match.label.length<4) continue
      const books=new Set(match.entry.terms.map(term=>term.book).filter(book=>book!==undefined))
      if (books.size===1 && [...books].some(book=>active.has(book))) vocabulary.push({...match,books})
    }
  }
  const marks:TermMark[]=[]
  for(const [i,run] of runs.entries()) {
    if (run.link) {
      const id=run.link.getAttribute('href')?.slice('#doc-'.length)
      if (id && lib.docs[id]?.kind==='term') {
        run.link.dataset.termIds=id
        run.link.dataset.termLabel=run.link.textContent || lib.docs[id].title
        run.link.dataset.termOffset=String(run.from)
        seen.terms.add(id)
      }
      continue
    }
    for(const match of automatic[i]) {
      const {from,to,label,entry}=match
      if (notes.some(note=>note.from<to && note.to>from)) continue
      const terms=entry.terms.filter(term=>term.id!==doc.id && term.book && active.has(term.book))
      const anchored=terms.filter(term=>citationCovers(term,doc,block,text,match))
      const books=terms.length && allowed ? doc.book ? allowed : contextBooks(text,match,sources,citations,vocabulary,allowed,termBooks) : undefined
      const candidates=anchored.length ? anchored : books ? terms.filter(term=>term.book && books.has(term.book)) :
        terms.filter(term=>allowed?.has(term.book!) && (!contextRequired.has(term.title) ||
          (doc.kind==='concept' && allowed.size===1 && doc.terms?.includes(term.id))))
      if (candidates.length) {
        const ids=candidates.map(term=>term.id)
        const key=ids.toSorted().join(',')
        if (!seen.terms.has(key) && !ids.every(id=>seen.terms.has(id))) {
          marks.push({from,to,label,ids,kind:'term'})
          seen.terms.add(key)
        }
        continue
      }
      const ids=entry.concepts
      if (!ids.length || ids.includes(doc.id) || seen.concepts.has(ids[0])) continue
      marks.push({from,to,label,ids,kind:'concept'})
      seen.concepts.add(ids[0])
    }
  }
  return marks
}
