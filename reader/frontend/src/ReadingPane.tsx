import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { ArticleTitle, EndPanel, Paragraphs } from './Article'
import { blocksFor, chunkSize, relocate, type Block, type Doc, type Place } from './model'
import { useReader, fail, notice } from './state'
import { charRect, readingBlocksFor, selectionFrom, termSnippet, viewportPlace } from './text'
import { TermPreview, termTrigger, type TermPeek } from './TermPreview'

type Slice = {doc:Doc;from:number;blocks:Block[]}
type Anchor = {place:Place;center?:boolean}
const columnGap = 42
// At 125% and 150% zoom clientWidth loses the fractional CSS pixel. Repeated
// relative turns amplify that loss and can even create a phantom last spread.
const spreadStep = (root:HTMLElement) => root.getBoundingClientRect().width + columnGap
const lastSpread = (root:HTMLElement, step:number) =>
  Math.max(0, Math.round((root.scrollWidth-root.clientWidth)/step))

// An odd number of columns needs room for the blank right-hand page. Otherwise
// the browser clamps the final spread half a page early and repeats a column.
function fitSpreads(root:HTMLElement) {
  const strip = root.querySelector<HTMLElement>('.paper-strip')
  if (!strip) return
  const step = spreadStep(root)
  const spreads = Math.max(1, Math.ceil((strip.scrollWidth + columnGap - 1) / step))
  root.style.setProperty('--spread-end', (spreads * step - columnGap - 1) + 'px')
}

function locateElement(root:HTMLElement,pos:Place) {
  return root.querySelector<HTMLElement>('[data-doc="'+pos.doc+'"][data-block="'+pos.i+'"]')
}

function restore(root:HTMLElement, {place,center}:Anchor, paged:boolean) {
  const el = locateElement(root,place)
  if(!el) return
  const footer = place.footer && !paged && el.closest('article')?.querySelector<HTMLElement>('[data-end]')
  if (footer && place.footer) {
    const details=footer.querySelector('details')
    if (details) details.open=place.footer.expanded
    root.scrollTop+=footer.getBoundingClientRect().top-root.getBoundingClientRect().top-place.footer.dy
    return
  }
  if(place.end) {
    if(paged) root.scrollLeft = root.scrollWidth
    else {
      const bottom = el.closest('article')!.getBoundingClientRect().bottom
      root.scrollTop += bottom - root.getBoundingClientRect().bottom
    }
    return
  }
  if(place.i===0 && place.dy===undefined && !place.quote && !place.offset) {
    root.scrollTop += el.closest('article')!.getBoundingClientRect().top - root.getBoundingClientRect().top
    root.scrollLeft = 0
    return
  }
  const frame = root.getBoundingClientRect()
  const found = place.quote && el.querySelector('.found-text')
  const rect = found ? found.getClientRects()[0] || found.getBoundingClientRect() : charRect(el,place.offset || 0)
  if(paged) {
    const step = spreadStep(root)
    root.scrollLeft = Math.max(0,Math.floor((rect.left-frame.left+root.scrollLeft+1)/step)*step)
  } else {
    const dy = place.dy ?? (center ? Math.min(frame.height*0.28,180) : 28)
    root.scrollTop += rect.top-frame.top-Math.min(dy,frame.height-35)
  }
}

function adjacent(slice:Slice,dir:number,sequence:string[],docs:Record<string,Doc>) {
  const {doc,from,blocks}=slice
  if(dir === 1 && from+blocks.length < doc.count) return {doc,from:from+blocks.length}
  if(dir === -1 && from>0) return {doc,from:Math.max(0,from-chunkSize(doc))}
  const other=docs[sequence[sequence.indexOf(doc.id)+dir]]
  if(!other) return
  return {doc:other,from:dir===1?0:Math.floor((other.count-1)/chunkSize(other))*chunkSize(other)}
}

type ReaderProps = {destination:Place;compact?:boolean;onPlace?:(place:Place)=>void}
export function ReadingPane({destination,compact=false,onPlace}:ReaderProps) {
  const m=useReader()
  const ref=useRef<HTMLDivElement>(null)
  const [slices,setSlices]=useState<Slice[]>([])
  const [error,setError]=useState('')
  const [retry,setRetry]=useState(0)
  const [page,setPage]=useState({at:1,total:1})
  const [choices,setChoices]=useState<string[]>()
  const [peek,setPeek]=useState<TermPeek>()
  const peekTimer=useRef<number | undefined>(undefined)
  const termOrigin=useRef<{trigger:HTMLElement;destination:Place} | undefined>(undefined)
  const restoringTermFocus=useRef(false)
  const generation=useRef(0)
  const restoring=useRef(false)
  const fetching=useRef(false)
  const queued=useRef<Anchor|null>(null)
  const remembered=useRef<Place>(destination)
  const loadedTarget=useRef<Place | undefined>(undefined)
  const restoredScroll=useRef<{x:number;y:number} | null>(null)
  const scrollFrame=useRef(0)
  const mostRecent=useRef(m)
  mostRecent.current=m
  const scope=useRef<string[]>([])
  const paged=!compact && m.prefs.page!=='scroll'
  const {lib}=m
  const currentSlices=useRef(slices)
  currentSlices.current=slices
  const onPlaceRef=useRef(onPlace)
  onPlaceRef.current=onPlace

  const report = useCallback((anchor?:Place)=>{
    const root=ref.current
    if (!root || restoring.current) return
    const visible=viewportPlace(root,lib,paged)
    if(!visible) return
    let {place,chars} = visible
    let pct = Math.min(99, visible.percent)
    if (anchor?.hash && !anchor.end) {
      const pinned=locateElement(root,anchor)
      if (pinned && anchor.hash===pinned.dataset.hash) {
        const box=charRect(pinned,anchor.offset || 0)
        const frame=root.getBoundingClientRect()
        if (box.bottom>frame.top && box.top<frame.bottom && box.right>frame.left && box.left<frame.right) {
          place=anchor
          chars=Number(pinned.dataset.start)+(anchor.offset || 0)
          pct=Math.min(99,Math.round(100*chars/Math.max(1,lib.docs[place.doc].chars)))
        }
      }
    }
    if(paged) {
      const step=spreadStep(root)
      const at = Math.round(root.scrollLeft/step)+1
      const total = lastSpread(root,step)+1
      setPage(before=>before.at === at && before.total === total?before:{at,total})
      if(at === 1 && currentSlices.current[0]?.from === 0) pct=0
      if(at === total && root.querySelector('[data-end]') &&
          (total>1 || currentSlices.current[0]?.from>0 || anchor?.end)) {
        pct=100
        const frame=root.getBoundingClientRect()
        const hasText=Array.from(visible.element.getClientRects()).some(r=>r.right>frame.left+2 && r.left<frame.right-2)
        // A whole short document may fit on the very first spread. Its text
        // anchor alone cannot distinguish Home from an explicit End on reopen.
        if (!hasText || (anchor?.end && total===1 && currentSlices.current[0]?.from===0))
          place={...place,end:true}
      }
    } else {
      const end = root.querySelector<HTMLElement>('[data-end="'+place.doc+'"]')
      if(end && end.getBoundingClientRect().top <= root.getBoundingClientRect().bottom+1 && root.scrollTop>0) pct=100
      if (place.i===0 && place.dy && place.dy>40) pct=0
      if (anchor?.end && anchor.doc===place.doc && end &&
          end.getBoundingClientRect().top<=root.getBoundingClientRect().bottom+1) {
        pct=100
        place={...place,end:true}
      }
    }
    remembered.current=place
    if(compact) onPlaceRef.current?.(place)
    else mostRecent.current.onCursor(place,Math.min(100,pct),chars)
  },[compact,lib,paged])

  const align = useCallback((anchor?:Anchor|null)=>{
    const root=ref.current
    if (!root) return
    if (paged) fitSpreads(root)
    if (anchor) restore(root,anchor,paged)
    restoredScroll.current={x:root.scrollLeft,y:root.scrollTop}
    // Appending a preloaded neighbour must not turn End into Home.
    report(anchor?.place ?? (remembered.current.end ? remembered.current : undefined))
  },[paged,report])

  const loadMore = useCallback(async (dir:number)=>{
    const items=currentSlices.current
    const root=ref.current
    if(!items.length || !root || fetching.current || restoring.current) return
    const next=adjacent(dir>0?items.at(-1)!:items[0],dir,scope.current,lib.docs)
    if(!next || items.some(s=>s.doc.id===next.doc.id && s.from===next.from)) return
    const mine=generation.current
    fetching.current=true
    try {
      const blocks=await readingBlocksFor(next.doc,next.from,lib)
      if(mine!==generation.current || !blocks.length) return
      const fresh={...next,blocks}
      const visible=viewportPlace(root,lib,paged)
      let list = dir>0 ? [...items,fresh] : [fresh,...items]
      if (paged) {
        list=[fresh]
        queued.current={place:{doc:next.doc.id,i:next.from,end:dir<0}}
      } else {
        if(list.length>7) {
          const removed = list[dir>0?0:list.length-1]
          if(visible && (visible.place.doc!==removed.doc.id || visible.place.i<removed.from ||
                     visible.place.i>=removed.from+removed.blocks.length)) {
            list=dir>0 ? list.slice(1) : list.slice(0,-1)
          }
        }
        if(visible && (dir<0 || list[0]!==items[0])) {
          const head=root.querySelector<HTMLElement>('.article-head')
          // Preserve the title in view when preceding blocks are inserted.
          const place={...visible.place}
          if(head && place.i===0 && !place.offset && place.dy===undefined) place.dy=visible.element.getBoundingClientRect().top-root.getBoundingClientRect().top
          queued.current={place}
        }
      }
      restoring.current=true
      setSlices(list)
    } catch(e) { fail(e) }
    finally { if(mine===generation.current) fetching.current=false }
  },[lib,paged])

  const checkEdges=useCallback(()=>{
    const root=ref.current
    if(!root || paged || restoring.current || fetching.current || !currentSlices.current.length) return
    if(root.scrollHeight-root.scrollTop-root.clientHeight < 740) void loadMore(1)
    else if(root.scrollTop<440 && (currentSlices.current[0].from>0 || root.scrollTop>0)) void loadMore(-1)
  },[paged,loadMore])

  useLayoutEffect(()=>{
    if (!slices.length || !ref.current) return
    restoring.current=false
    align(queued.current)
    queued.current=null
    const id=requestAnimationFrame(checkEdges)
    return ()=>cancelAnimationFrame(id)
  },[slices])

  useLayoutEffect(()=>{
    const mine=++generation.current
    // A layout change must use the last visible character, even after scrolling
    // into a different chapter from the original navigation destination.
    const startAt=loadedTarget.current===destination ? remembered.current : destination
    const doc=lib.docs[startAt.doc]
    if(!doc) { setError('无法打开这份资料'); return }
    scope.current=compact || !doc.round ? [doc.id] : m.readingRounds[doc.round-1].groups.flatMap(g=>g.ids)
    setError('')
    setChoices(undefined)
    setPeek(undefined)
    restoring.current=true
    fetching.current=false
    async function start() {
      let pos = startAt
      if(pos.version && pos.version!==doc.version && pos.hash && !doc.id.startsWith('custom')) {
        const match = await relocate(pos)
        if(mine!==generation.current) return
        if(!match.exact) {
          notice('原文已变化，暂时定位到原章节附近。可在笔记中重新定位。')
          if(!compact && !m.reference) m.updateProgress(pos.doc,{unresolved:pos})
        }
        pos=match.loc
      }
      const i = Math.max(0,Math.min(doc.count-1,pos.i || 0))
      const size=chunkSize(doc)
      const from=Math.floor(i/size)*size
      const blocks=await readingBlocksFor(doc,from,lib)
      if(mine!==generation.current) return
      const result = [{doc,from,blocks}]
      if(!paged && from>0 && i-from<5) {
        result.unshift({doc,from:from-size,blocks:await readingBlocksFor(doc,from-size,lib)})
      }
      if(!paged && from+size<doc.count && i+6>=from+size) {
        result.push({doc,from:from+size,blocks:await readingBlocksFor(doc,from+size,lib)})
      }
      if(mine!==generation.current) return
      loadedTarget.current=destination
      remembered.current={...pos,i}
      queued.current={place:remembered.current,center:!!pos.quote}
      if(ref.current) {
        ref.current.scrollLeft=0
        ref.current.scrollTop=0
      }
      setSlices(result)
      const next=adjacent(result.at(-1)!,1,scope.current,lib.docs)
      if(next) void blocksFor(next.doc,next.from).catch(()=>{})
    }
    void start().catch(e=>{ if(mine===generation.current) setError(e.message) })
    return ()=>{generation.current++;cancelAnimationFrame(scrollFrame.current)}
  },[destination,lib,paged,retry,m.readingRounds])

  const layout = [m.prefs.width,m.prefs.font,m.prefs.size,m.prefs.leading,m.prefs.spacing,m.prefs.indent,
    m.prefs.split,m.prefs.tracking,m.prefs.page,m.focus,m.panel,m.prefs.left,m.prefs.leftWidth,m.prefs.rightWidth].join('/')
  useLayoutEffect(()=>{
    if (!ref.current || restoring.current) return
    align({place:remembered.current})
  },[layout,align])

  useEffect(()=>{
    const root = ref.current
    if(!root) return
    let bounds=root.getBoundingClientRect()
    const observer=new ResizeObserver(()=>{
      const next=root.getBoundingClientRect()
      if(!restoring.current && (next.width!==bounds.width || next.height!==bounds.height)){
        bounds=next
        align({place:remembered.current})
      }
    })
    observer.observe(root)
    return ()=>observer.disconnect()
  },[align])

  const step = useCallback((dir:number)=>{
    const el=ref.current
    if(!el) return
    if(paged) {
      const width=spreadStep(el)
      const next=Math.round(el.scrollLeft/width)+dir
      if(next<0 || next>lastSpread(el,width)) void loadMore(dir)
      else el.scrollLeft=next*width
    } else {
      const was=el.scrollTop
      el.scrollTop+=dir*(el.clientHeight-55)
      if(Math.abs(was-el.scrollTop)<1) void loadMore(dir)
    }
  },[loadMore,paged])

  useEffect(()=>{
    const root=ref.current
    if(!root) return
    const keys=(e:KeyboardEvent)=>{
      const model=mostRecent.current
      if(e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || model.popup || model.selection) return
      const target = e.target as HTMLElement
      if(target.closest('input,textarea,select,[contenteditable]') || (e.key===' ' && target.closest('button'))) return
      if (compact || target.closest('.term-flyout') || (target.closest('.knowledge-pane') && !root.contains(target))) return
      if (['PageDown',' ','PageUp','ArrowLeft','ArrowRight'].includes(e.key)) {
        e.preventDefault()
        step(e.key==='PageUp' || e.key==='ArrowLeft' || e.shiftKey ? -1:1)
      } else if(['ArrowUp','ArrowDown'].includes(e.key)) {
        e.preventDefault()
        const dir=e.key==='ArrowDown'?1:-1
        if(paged) step(dir)
        else root.scrollTop += dir*52
      }
    }
    let lastTurn = 0
    const wheel=(e:WheelEvent)=>{
      if(paged && Math.abs(e.deltaY)>5 && !e.ctrlKey) {
        e.preventDefault()
        if (Date.now()-lastTurn>240) {
          step(Math.sign(e.deltaY))
          lastTurn=Date.now()
        }
      } else if(root.scrollTop<=1 && e.deltaY<0) void loadMore(-1)
    }
    window.addEventListener('keydown',keys)
    root.addEventListener('wheel',wheel,{passive:false})
    return ()=>{
      window.removeEventListener('keydown',keys)
      root.removeEventListener('wheel',wheel)
    }
  },[step,compact,paged,loadMore])

  useEffect(()=>{
    if (m.popup || m.selection || !m.prefs.tips) setPeek(undefined)
  },[m.popup,m.selection,m.prefs.tips])

  useEffect(()=>()=>clearTimeout(peekTimer.current),[])

  useEffect(()=>{
    if (compact || m.panel || m.popup) return
    const origin=termOrigin.current
    termOrigin.current=undefined
    if (origin?.destination!==destination || !origin.trigger.isConnected) return
    if (document.activeElement!==document.body) return
    restoringTermFocus.current=true
    origin.trigger.focus({preventScroll:true})
    restoringTermFocus.current=false
  },[compact,destination,m.panel,m.popup])

  function hidePeek() {
    clearTimeout(peekTimer.current)
    setPeek(undefined)
  }

  function showPeek(trigger:HTMLElement | null) {
    if (!trigger || restoringTermFocus.current || m.popup || m.selection || !window.getSelection()?.isCollapsed) return
    clearTimeout(peekTimer.current)
    setPeek(current=>current?.choose || current?.trigger===trigger ? current : {trigger,choose:false})
  }

  function leavePeek() {
    clearTimeout(peekTimer.current)
    peekTimer.current=window.setTimeout(()=>{
      setPeek(current=>current?.choose || current?.trigger===document.activeElement ? current : undefined)
    },140)
  }

  function openTerm(id:string,trigger:HTMLElement) {
    hidePeek()
    if (!compact) termOrigin.current={trigger,destination}
    m.inspect({doc:id,i:0,snippet:termSnippet(trigger)})
  }

  function handleScroll() {
    if(restoring.current) return
    const root=ref.current
    const last=restoredScroll.current
    if (root && last?.x===root.scrollLeft && last.y===root.scrollTop) return
    restoredScroll.current=null
    if (peek && !peek.choose && peek.trigger!==document.activeElement) hidePeek()
    cancelAnimationFrame(scrollFrame.current)
    scrollFrame.current=requestAnimationFrame(()=>{
      report()
      checkEdges()
    })
  }
  function activate(e: React.MouseEvent | React.KeyboardEvent) {
    const el=e.target as HTMLElement
    const term=termTrigger(el)
    const node = el.closest<HTMLElement>('[data-concept],[data-note],[data-footnote],a,.zoom-table')
    if(!(term || node) || !window.getSelection()?.isCollapsed) return
    e.preventDefault()
    if(node?.dataset.note) {
      const n=m.notes.find(n=>n.id===node.dataset.note)
      if(n) m.edit(n)
    } else if (term) {
      const ids=(term.dataset.termIds || '').split(',').filter(id=>lib.docs[id])
      if (ids.length>1) setPeek({trigger:term,choose:true})
      else if (ids[0]) openTerm(ids[0],term)
    } else if(node?.dataset.footnote) {
      const doc=node.closest<HTMLElement>('[data-doc]')!.dataset.doc!
      m.inspect({doc,i:Number(node.dataset.footnote),quote:node.textContent || ''})
    } else if(node?.dataset.concept) {
      const ids=node.dataset.concept.split(',')
      if(ids.length>1) setChoices(ids)
      else m.inspect({doc:ids[0],i:0})
    } else if(node?.matches('.zoom-table')) {
      m.setTable(node.nextElementSibling?.innerHTML || '')
      m.open('table')
    } else if(node) {
      const id=node.getAttribute('href')?.replace('#doc-','')
      if(id==='@library') m.open('library')
      else if(id==='@concepts') m.open('knowledge')
      else if(id && lib.docs[id]) {
        if(lib.docs[id].kind==='term') openTerm(id,node)
        else if(!compact && id.startsWith('ch') && node.closest('ol')) m.go({doc:id,i:0})
        else m.inspect({doc:id,i:0})
      }
    }
  }
  const mode = paged ? ' paged '+m.prefs.page : ''
  return <div className={'reading-pane'+(compact?' compact':'')+mode}>
    <div className="paper-scroll" ref={ref} tabIndex={0} aria-label={compact?'查阅正文':'阅读正文'}
      onScroll={handleScroll}
      onKeyDown={e=>{
        const simulated=e.target instanceof Element && e.target.closest('span[role=button]')
        if(!e.repeat && (e.key==='Enter' || (e.key===' ' && simulated))) activate(e)
      }}
      onPointerOver={e=>{if(e.pointerType!=='touch') showPeek(termTrigger(e.target))}}
      onPointerOut={e=>{if(termTrigger(e.target)!==termTrigger(e.relatedTarget)) leavePeek()}}
      onFocus={e=>showPeek(termTrigger(e.target))}
      onBlur={e=>{if(termTrigger(e.target)) leavePeek()}}
      onMouseUp={()=>{ if(ref.current) m.setSelection(selectionFrom(ref.current,lib)) }}
      onClick={activate}>
      {error ? <div className="empty"><p>{error}</p><button onClick={()=>setRetry(r=>r+1)}>重新加载</button></div> :
        <div className="paper-strip">
          {slices.map(s=><article className={'article article-'+s.doc.kind} key={s.doc.id+'-'+s.from} data-part={s.doc.id}>
            {s.from===0 && <ArticleTitle doc={s.doc} small={compact}/>}
            <Paragraphs doc={s.doc} blocks={s.blocks} lib={lib} notes={m.notes} tips={m.prefs.tips} split={m.prefs.split} destination={destination}/>
            {s.from+s.blocks.length===s.doc.count && <EndPanel doc={s.doc} compact={compact} paged={paged}/>}
          </article>)}
        </div>}
    </div>
    {paged && <div className="page-tools">
      <button aria-label="上一页" onClick={()=>step(-1)}><ChevronLeft size={16}/></button>
      <span>{slices[0]?.doc.kind==='book'?'本段 ':''}{page.at} / {page.total}</span>
      <button aria-label="下一页" onClick={()=>step(1)}><ChevronRight size={16}/></button>
    </div>}
    {peek && peek.trigger.isConnected && <TermPreview peek={peek} lib={lib} onChoose={id=>openTerm(id,peek.trigger)}
      onDismiss={hidePeek} onEnter={()=>clearTimeout(peekTimer.current)} onLeave={leavePeek}/>}
    {choices && <div className="term-choices">{choices.map(id=><button key={id} onClick={()=>{setChoices(undefined);m.inspect({doc:id,i:0})}}>{lib.docs[id].title}</button>)}<button onClick={()=>setChoices(undefined)}>取消</button></div>}
  </div>
}
