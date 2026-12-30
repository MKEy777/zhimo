import DOMPurify from 'dompurify'
import { blocksFor, chunkSize, isMarked, type Block, type Doc, type Library, type MarkPart, type Note, type Place, type SelectionInfo } from './model'
import { automaticTermBooks, matchAnnotations, quoteOffset, termSubheading, type TermSeen, type TextRun } from './termMatching'

export function cleanHtml(html: string) {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['p','strong','em','del','s','a','code','pre','blockquote','ul','ol','li','table',
      'thead','tbody','tr','th','td','h2','h3','h4','h5','h6','hr','br','sup','sub','span','mark'],
    ALLOWED_ATTR: ['href','start','colspan','rowspan'],
    ALLOWED_URI_REGEXP: /^#doc-[\w@-]+$/,
    ALLOW_DATA_ATTR: false,
  })
}
export const escapeText = (s: string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')

type Decoration = {
  from:number;to:number;className:string;id?:string;targets?:string;tip?:string;footnote?:number
  term?:{ids:string[];label:string;offset:number}
}
type TermBlock = Block & { priorTerms?:string[] }

function markup(text: string, spans: Decoration[], indentBreaks: number[]) {
  const result = document.createDocumentFragment()
  const limits = new Set([0,text.length,...indentBreaks])
  for(const s of spans) {
    limits.add(Math.max(0,s.from))
    limits.add(Math.min(text.length,s.to))
  }
  const points = [...limits].sort((a,b) => a-b)
  for(let i=1; i<points.length; i++) {
    const from = points[i-1], to = points[i]
    if(indentBreaks.includes(from)) {
      const split = document.createElement('span')
      split.className = 'break-line'
      result.appendChild(split)
    }
    const here = spans.filter(s => s.from<=from && s.to>=to)
    if (here.length === 0) result.append(text.slice(from,to))
    else {
      const tag = document.createElement('span')
      tag.textContent = text.slice(from,to)
      tag.className = here.map(s=>s.className).join(' ')
      for(const s of here) {
        if(s.id) tag.dataset.note = s.id
        if(s.targets) tag.dataset.concept = s.targets
        if(s.footnote!==undefined) tag.dataset.footnote = String(s.footnote)
        if(s.tip) tag.title = s.tip
      }
      const term=here.find(s=>s.term)
      if (term?.term) {
        tag.dataset.termIds=term.term.ids.join(',')
        tag.dataset.concept=tag.dataset.termIds
        tag.dataset.termLabel=term.term.label
        tag.dataset.termOffset=String(term.term.offset)
        tag.removeAttribute('title')
        if (from===term.from) {
          tag.setAttribute('aria-label',term.term.label)
          if (term.term.ids.length>1) tag.setAttribute('aria-haspopup','dialog')
        }
      }
      if(term ? from===term.from : tag.dataset.concept || tag.dataset.note || tag.dataset.footnote) {
        tag.setAttribute('role','button')
        tag.tabIndex = 0
      }
      result.appendChild(tag)
    }
  }
  return result
}

function visualBreaks(text: string) {
  const breaks = []
  if(text.length > 290) {
    let start = 0
    for (const m of text.matchAll(/[。？！][」”’）】]?/g)) {
      const end = m.index! + m[0].length
      if (end-start > 125 && text.length-end > 50) {
        breaks.push(end)
        start = end
      }
    }
  }
  return breaks
}

function fillBlock(box:HTMLElement, block:Block) {
  if(block.html) box.innerHTML=cleanHtml(block.html)
  else {
    const el=document.createElement(block.kind === 'quote' ? 'blockquote' : block.kind)
    el.textContent=block.text
    box.replaceChildren(el)
  }
}

function blockText(box:HTMLElement, termEnabled:boolean, collectRuns:boolean) {
  const value=box.textContent || ''
  const excluded=termEnabled ? Array.from(value.matchAll(/〔注[:：][^〕]+〕|\[\d{1,3}\]|\$\$?[^$\s][^$\n]*?(?<!\s)\$\$?/g),
    match=>({from:match.index,to:match.index+match[0].length})) : []
  const walker=document.createTreeWalker(box,NodeFilter.SHOW_TEXT)
  const nodes:Array<{node:Text;from:number}> = []
  const runs:TextRun[]=[]
  let offset=0
  let container:Element|null=null
  while(walker.nextNode()) {
    const node=walker.currentNode as Text
    const from=offset
    offset+=node.length
    nodes.push({node,from})
    const parent=node.parentElement
    if (!collectRuns || !parent || !node.length || parent.closest('h2,h3,h4,h5,h6,code,pre')) continue
    const link=parent.closest<HTMLAnchorElement>('a[href^="#doc-"]') || undefined
    if (parent.closest('a') && !link) continue
    const owner=link || parent.closest('p,li,th,td,blockquote') || box
    const append=(start:number,end:number)=>{
      if (start>=end) return
      const previous=runs.at(-1)
      if (previous && container===owner && previous.to===start) previous.to=end
      else runs.push({from:start,to:end,link})
      container=owner
    }
    let open=from
    for(const skip of excluded) {
      if (skip.to<=open || skip.from>=offset) continue
      append(open,skip.from)
      open=skip.to
    }
    append(open,offset)
  }
  return {value,nodes,runs}
}

function newSection(doc:Doc, block:Block, sections:Set<number>, terms:boolean, unit?:string) {
  return sections.has(block.i) || /^h[2-6]$/.test(block.kind) ||
    (terms && termSubheading(doc,block)) ||
    (!!block.unit && unit!==undefined && unit!==block.unit)
}

const termBlockCache = new WeakMap<Library,WeakMap<Block[],TermBlock[]>>()

export async function readingBlocksFor(doc:Doc, from:number, lib:Library):Promise<TermBlock[]> {
  const blocks=await blocksFor(doc,from)
  const allowed=automaticTermBooks(lib,doc)
  const first=blocks[0]
  if (!allowed || !from || !first || first.sectionStart===from) return blocks
  const sections=new Set(doc.toc.map(item=>item.i))
  if (newSection(doc,first,sections,true)) return blocks
  let cache=termBlockCache.get(lib)
  if (!cache) {
    cache=new WeakMap()
    termBlockCache.set(lib,cache)
  }
  const cached=cache.get(blocks)
  if (cached) return cached

  // A cold jump needs at most two previous chunks, even within very long sections.
  const size=chunkSize(doc)
  const startOfSection=first.sectionStart ?? doc.toc.findLast(item=>item.i<from)?.i ?? 0
  const fromContext=Math.max(startOfSection,from-size*2)
  const loads:Promise<Block[]>[]=[]
  for(let i=Math.floor(fromContext/size)*size;i<from;i+=size) loads.push(blocksFor(doc,i))
  const loaded=await Promise.allSettled(loads)
  const prefix=loaded.flatMap(part=>part.status==='fulfilled' ? part.value : [])
    .filter(block=>block.i>=fromContext && block.i<from)
  const start=prefix.findLastIndex((block,i)=>newSection(doc,block,sections,true,prefix[i-1]?.unit))
  const seen:TermSeen={terms:new Set(start<0 ? (first as TermBlock).priorTerms : []),concepts:new Set()}
  const previous=loaded[0]
  if (start<0 && previous?.status==='fulfilled' && previous.value[0]?.i===fromContext &&
      previous.value[0].sectionStart===first.sectionStart) {
    for(const id of cache.get(previous.value)?.[0].priorTerms || []) seen.terms.add(id)
  }
  const box=document.createElement('div')
  for (const block of prefix.slice(Math.max(0,start))) {
    if (block.footnote || termSubheading(doc,block)) continue
    fillBlock(box,block)
    const {value,runs}=blockText(box,true,true)
    matchAnnotations(lib,doc,block,value,runs,seen,allowed)
  }
  const rows=[{...blocks[0],priorTerms:[...seen.terms]},...blocks.slice(1)]
  if (loaded.every(part=>part.status==='fulfilled')) cache.set(blocks,rows)
  return rows
}

export function renderBlocks(doc:Doc, blocks:TermBlock[], lib:Library, notes:Note[], tips:boolean, split:boolean, target?:Place) {
  const seen:TermSeen={terms:new Set(),concepts:new Set()}
  const dated = notes.filter(n => n.doc === doc.id && isMarked(n))
  const sections = new Set(doc.toc.map(item=>item.i))
  const allowed=automaticTermBooks(lib,doc)
  let unit:string|undefined
  const box = document.createElement('div')
  return blocks.map(block => {
    if (newSection(doc,block,sections,!!allowed,unit)) {
      seen.terms.clear()
      seen.concepts.clear()
    }
    unit=block.unit || unit
    for (const id of block.priorTips || []) {
      if (lib.docs[id]?.kind==='term') seen.terms.add(id)
      else seen.concepts.add(id)
    }
    for (const id of block.priorTerms || []) seen.terms.add(id)
    const spans: Decoration[] = []
    for(const n of dated) {
      for(const segment of n.parts || []) {
        if (segment.i !== block.i || segment.hash !== block.hash) continue
        spans.push({from:segment.from,to:segment.to,className:'inkmark mark-'+n.kind,id:n.id,tip:n.text || '查看标记'})
      }
    }
    fillBlock(box,block)
    if(doc.id === 'ch00' && block.kind === 'ol') {
      box.querySelectorAll('li').forEach((item,n) => {
        const a = document.createElement('a')
        a.href = '#doc-ch'+String(n+1).padStart(2,'0')
        a.textContent = item.textContent
        item.replaceChildren(a)
      })
    }
    const terms=block.footnote ? undefined : allowed
    const heading=!!terms && termSubheading(doc,block)
    const {value,nodes,runs}=blockText(box,!!terms,tips && !heading && !block.footnote)
    if(target?.i === block.i && target.quote) {
      const i=quoteOffset(value,target)
      if (i >= 0) spans.push({from:i,to:i+target.quote.length,className:'found-text'})
    }
    if (doc.kind==='book') {
      for(const m of block.text.matchAll(/〔注[:：][^〕]+〕/g)) {
        spans.push({from:m.index!,to:m.index!+m[0].length,className:'inline-footnote'})
      }
      if(block.refs) for(const m of block.text.matchAll(/\[(\d{1,3})\]/g)) {
        const footnote=block.refs[m[1]]
        if(footnote!==undefined) spans.push({from:m.index!,to:m.index!+m[0].length,
          className:'footnote-ref',footnote,tip:'查看注释 '+m[1]})
      }
    }
    const marks=runs.length ? matchAnnotations(lib,doc,block,value,runs,seen,terms,spans.filter(span=>span.id)) : []
    for (const {from,to,label,ids,kind} of marks) {
      if (kind==='term') spans.push({from,to,className:'term term-entry',term:{ids,label,offset:from}})
      else spans.push({from,to,className:'term',targets:ids.join(','),
        tip:ids.length>1 ? '选择概念' : lib.docs[ids[0]]?.definition})
    }
    for(const {node,from:offset} of nodes) {
      const text = node.data
      const local = spans.filter(s => s.from < offset+text.length && s.to > offset)
        .map(s => ({...s,from:s.from-offset,to:s.to-offset}))
      const gaps = split && block.kind === 'p' ? visualBreaks(text) : []
      if (local.length || gaps.length) node.replaceWith(markup(text,local,gaps))
    }
    return {block,html:box.innerHTML}
  })
}

function rawText(element:Element) {
  if(!element.querySelector('.formula-render')) return element.textContent || ''
  const copy=element.cloneNode(true) as Element
  copy.querySelectorAll('.formula-render').forEach(item=>item.remove())
  return copy.textContent || ''
}

export function termSnippet(trigger:HTMLElement) {
  const paragraph=trigger.closest('[data-block]')?.querySelector('.block-content')
  if (!paragraph) return
  const source=rawText(paragraph)
  const offset=trigger.dataset.termOffset===undefined ? charOffset(paragraph,trigger,0) : Number(trigger.dataset.termOffset)
  const from=Math.max(0,offset-175)
  const to=Math.min(source.length,offset+205)
  return (from ? '…' : '')+source.slice(from,to).trim()+(to<source.length ? '…' : '')
}

function charOffset(element:Element,node:Node,offset:number) {
  const range = document.createRange()
  range.selectNodeContents(element)
  range.setEnd(node,offset)
  if (!element.querySelector('.formula-render')) return range.toString().length
  const copy=range.cloneContents()
  copy.querySelectorAll('.formula-render').forEach(item=>item.remove())
  return copy.textContent?.length || 0
}

function locationInfo(el:HTMLElement,lib:Library) {
  const doc=el.dataset.doc!
  return {
    doc, i:Number(el.dataset.block), hash:el.dataset.hash, version:lib.docs[doc].version,
    unit:el.dataset.unit, line:Number(el.dataset.line) || undefined,
    page:Number(el.dataset.page) || undefined, chapter:Number(el.dataset.chapter) || undefined,
    before:el.previousElementSibling?.getAttribute('data-hash') || '',
    after:el.nextElementSibling?.getAttribute('data-hash') || '',
  }
}

export function selectionFrom(root:HTMLElement, lib:Library):SelectionInfo|undefined {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount || sel.isCollapsed) return
  const range = sel.getRangeAt(0)
  if(!root.contains(range.commonAncestorContainer)) return
  const rect = range.getBoundingClientRect()
  const parts:MarkPart[] = []
  let doc = ''
  for(const el of root.querySelectorAll<HTMLElement>('[data-block]')) {
    if(!range.intersectsNode(el)) continue
    const text = rawText(el)
    const from = el.contains(range.startContainer) ? charOffset(el,range.startContainer,range.startOffset) : 0
    const to = el.contains(range.endContainer) ? charOffset(el,range.endContainer,range.endOffset) : text.length
    const selected = text.slice(from,to)
    if(!selected.trim()) continue
    if (doc && doc !== el.dataset.doc) return
    doc = el.dataset.doc!
    parts.push({i:Number(el.dataset.block),hash:el.dataset.hash!,from,to,text:selected})
  }
  if(!doc || !parts.length) return
  const first = parts[0]
  const el=root.querySelector<HTMLElement>('[data-doc="'+doc+'"][data-block="'+first.i+'"]')!
  const loc = {...locationInfo(el,lib),offset:first.from,quote:first.text}
  return {loc,quote:parts.map(p=>p.text).join('\n'),parts,x:rect.left+rect.width/2,y:Math.max(80,rect.top)}
}

export function charRect(element:Element, offset:number) {
  const walker = document.createTreeWalker(element,NodeFilter.SHOW_TEXT)
  while(walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.parentElement?.closest('.formula-render')) continue
    if (offset < node.length) {
      const range = document.createRange()
      range.setStart(node,Math.max(offset,0))
      range.setEnd(node,Math.min(node.length,Math.max(offset,0)+1))
      const r = range.getBoundingClientRect()
      if(r.height) return r
      break
    }
    offset -= node.length
  }
  return element.getBoundingClientRect()
}

export function viewportPlace(root: HTMLElement, library: Library, paged: boolean) {
  const frame = root.getBoundingClientRect()
  const elements = Array.from(root.querySelectorAll<HTMLElement>('[data-block]'))
  if (!elements.length) return
  const line = frame.top + 30
  const inPage = (r:DOMRect) => r.right>frame.left+2 && r.left<frame.right-2
  const footer = !paged && Array.from(root.querySelectorAll<HTMLElement>('[data-end]')).find(node=>{
    const rect=node.getBoundingClientRect()
    if (rect.bottom<=line) return false
    const previous=node.previousElementSibling?.lastElementChild?.getBoundingClientRect()
    return rect.top<=line || (previous && previous.bottom<=line)
  })
  const tail = footer && footer.closest('article')?.querySelector<HTMLElement>('.paragraph:last-child')
  const el = tail || elements.find(node => paged
    ? Array.from(node.getClientRects()).some(inPage)
    : node.getBoundingClientRect().bottom > line) ||
    (paged && root.scrollLeft < 1 ? elements[0] : elements.at(-1)!)
  const rect = paged ? Array.from(el.getClientRects()).find(inPage) || el.getBoundingClientRect()
                     : el.getBoundingClientRect()
  const x = Math.max(rect.left,frame.left)+16
  const y = Math.min(frame.bottom-4, Math.max(rect.top+15,line))
  let offset = 0
  const point = document.caretRangeFromPoint?.(x,y)
  if(point && el.contains(point.startContainer)) {
    offset = charOffset(el,point.startContainer,point.startOffset)
  }
  const doc = el.dataset.doc!
  const str = rawText(el)
  const i = Number(el.dataset.block)
  const dy = Math.round(charRect(el,offset).top-frame.top)
  const place:Place = {...locationInfo(el,library),offset,dy,
    sample:str.slice(offset,offset+64) || str.slice(-48)}
  if(footer && tail) {
    place.footer={dy: Math.round(footer.getBoundingClientRect().top-frame.top),
      expanded:!!footer.querySelector('details[open]')}
  }
  const chars = Number(el.dataset.start)+offset
  let percent = Math.round(100*chars/Math.max(1,library.docs[doc].chars))
  if(!paged && root.scrollTop < 5 && i === 0) percent=0
  return {place,percent,chars,element:el}
}
