import type { Block, Doc, Library, Place } from './model'

type Alias = { terms: Doc[]; concepts: string[] }

const capitalBooks: ReadonlySet<string> = new Set(['b02'])
const valueComparisonBooks: ReadonlySet<string> = new Set(['b02','b03'])

export function automaticTermBooks(doc:Doc): ReadonlySet<string> | undefined {
  if (doc.kind==='book' && doc.book==='b02') return capitalBooks
  if (doc.kind==='chapter' && doc.id==='ch02') return valueComparisonBooks
  if ((doc.kind==='chapter' || doc.kind==='concept') && doc.books?.includes('b02')) return capitalBooks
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
  for (const doc of Object.values(lib.docs)) {
    const title=doc.title.trim().toLowerCase()
    const names=new Set((doc.aliases || []).map(alias=>alias.trim().toLowerCase()))
    if (doc.kind==='concept' || doc.kind==='term') names.add(title)
    for (const name of names) {
      if (name.length<2 || name.length>50) continue
      // Short Chinese synonyms are still searchable. In prose, prefer their headwords.
      if (doc.kind==='term' && name!==title && /^\p{Script=Han}{2}$/u.test(name)) continue
      const entry=entries.get(name) || {terms:[],concepts:[]}
      if (doc.kind==='term') entry.terms.push(doc)
      else entry.concepts.push(doc.id)
      entries.set(name,entry)
    }
  }
  const bookNames=new Map<string,Set<string>>()
  for(const book of lib.books) {
    if(book.author) {
      const titles=bookNames.get(book.author) || new Set<string>()
      titles.add(book.id)
      bookNames.set(book.author,titles)
    }
    if(book.title) bookNames.set(`《${book.title.split(' · ')[0]}》`,new Set([book.id]))
  }
  const authorPattern=new RegExp([...bookNames.keys()].sort((a,b)=>b.length-a.length).map(escapePattern).join('|') || '(?!)','g')
  return {entries,patterns:new Map<ReadonlySet<string>|undefined,RegExp>(),bookNames,authorPattern}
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
const literalLookup = new Set(['需要'])
const contextRequired = new Set(['效用','饱和','稀缺','剩余价值','资本','劳动','市场','价格'])

function contextBooks(text:string, at:Match, authors:BookCue[], vocabulary:BookCue[]) {
  const left=text.slice(0,at.from)
  const right=text.slice(at.to)
  const sentenceStart=1+Math.max(left.lastIndexOf('。'),left.lastIndexOf('？'),left.lastIndexOf('！'),left.lastIndexOf('；'),left.lastIndexOf('\n'))
  const tail=right.search(/[。？！；\n]/u)
  const sentenceEnd=tail===-1 ? text.length : at.to+tail
  const clauseStart=1+Math.max(sentenceStart-1,left.lastIndexOf('，'),left.lastIndexOf('、'))
  const clause=text.slice(clauseStart,at.from)
  const inClause=authors.filter(cue=>cue.from>=clauseStart && cue.to<=at.from)
  if (comparison.test(clause)) return
  if (inClause.length) return sharedBooks(inClause)
  const cited=authors.filter(cue=>cue.from>=at.to && cue.to<=sentenceEnd &&
    /^[^。！？「“]{0,80}[」”][^（）()]{0,5}[（(][^）)]*$/u.test(text.slice(at.to,cue.from)))
  if (cited.length) return sharedBooks(cited)
  const inSentence=authors.filter(cue=>cue.from>=sentenceStart && cue.to<=at.from)
  if (inSentence.length) return sharedBooks(inSentence)
  if (comparison.test(text.slice(sentenceStart,sentenceEnd))) return
  const earlier=authors.some(cue=>cue.to<=at.from)
  return (earlier ? sharedBooks(authors) : undefined) ||
    sharedBooks(vocabulary.filter(cue=>cue.from>=sentenceStart && cue.to<=sentenceEnd))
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
  const {entries,patterns,bookNames,authorPattern}=aliasIndex(lib)
  let pattern=patterns.get(allowed)
  if (!pattern) {
    pattern=aliasPattern([...entries].filter(([,entry])=>entry.concepts.length || entry.terms.some(term=>
      term.book && allowed?.has(term.book) && !literalLookup.has(term.title))).map(([name])=>name))
    patterns.set(allowed,pattern)
  }
  const automatic=runs.map(run=>run.link ? [] : matchesIn(text,run,pattern,entries))
  const authors:BookCue[]=[]
  const vocabulary:BookCue[]=[]
  if (allowed && !doc.book) {
    for (const m of text.matchAll(authorPattern)) {
      const books=bookNames.get(m[0])!
      authors.push({books,from:m.index,to:m.index+m[0].length})
    }
    for(const match of automatic.flat()) {
      if (match.label.length<4 || match.entry.terms.length!==1) continue
      const book=match.entry.terms[0].book
      if (book && !bookNames.has(text.slice(match.from-1,match.to+1))) {
        vocabulary.push({books:new Set([book]),from:match.from,to:match.to})
      }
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
      if (allowed && bookNames.has(text.slice(from-1,to+1))) continue
      const terms=allowed ? entry.terms.filter(term=>term.id!==doc.id && term.book && allowed.has(term.book) &&
        !literalLookup.has(term.title)) : []
      const anchored=terms.filter(term=>citationCovers(term,doc,block,text,match))
      const books=terms.length ? doc.book ? new Set([doc.book]) : contextBooks(text,match,authors,vocabulary) : undefined
      const candidates=anchored.length ? anchored : books ? terms.filter(term=>term.book && books.has(term.book)) :
        terms.filter(term=>!contextRequired.has(term.title) && (!doc.books?.length || !term.book || doc.books.includes(term.book)))
      if (candidates.length) {
        if (notes.some(note=>note.from<to && note.to>from)) continue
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
