import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, BookMarked, Bookmark, Check, ChevronDown, CircleCheck, Clock3, ExternalLink, FileText, ListTree, Maximize2, MessagesSquare, Plus, RotateCcw, X } from 'lucide-react'
import { marked } from 'marked'
import { chapterLabel, estimate, getBook, kinds, newNote, noteKinds, type Block, type Doc, type Library, type Note, type Place } from './model'
import { useReader, fail, notice } from './state'
import { cleanHtml, renderBlocks } from './text'
import { onFlush } from './writes'
import { RequestError } from './api'

export function ArticleTitle({doc,small=false}:{doc:Doc;small?:boolean}) {
  const m = useReader()
  const label = doc.kind === 'chapter' ? chapterLabel(doc.number!) : kinds[doc.kind]
  const book = getBook(m.lib,doc.book)
  const last = m.progress[doc.id]
  return <header className="article-head">
    <div className="kicker"><span/>{label}<span/></div>
    <h1>{doc.title}</h1>
    <div className="byline">
      {doc.author && <><span>{doc.author}</span><b>·</b></>}
      {doc.chars > 0 && <><span>{doc.chars.toLocaleString('zh-CN')} 字</span><b>·</b>
        <span><Clock3 size={14}/>约 {estimate(doc.chars,m.speed)} 分钟</span></>}
      {last?.done && <><b>·</b><span><Check size={15}/>已读</span></>}
    </div>
    {doc.kind==='book' && book?.note && !small && <details className="book-guide">
      <summary>阅读提示与单书笔记<ChevronDown size={15}/></summary>
      <p>{book.hint}</p>
      <button className="text-action" onClick={()=>m.inspect({doc:book.note,i:0})}>查阅这本书的笔记 <ExternalLink size={14}/></button>
    </details>}
    {doc.kind==='essay' && <div className="essay-refs">{doc.chapters?.map(id=>
      <button className="chip" key={id} onClick={()=>m.inspect({doc:id,i:0})}>{m.lib.docs[id].title}</button>)}</div>}
  </header>
}

export function Markdown({text}:{text:string}) {
  const html = useMemo(()=>cleanHtml(marked.parse(text,{async:false}) as string),[text])
  return <div className="markdown" dangerouslySetInnerHTML={{__html:html}}/>
}

export function KeepDraft({note,close=false}:{note:Note;close?:boolean}) {
  const m=useReader()
  const [busy,setBusy]=useState(false)
  return <button disabled={busy} className="text-action" onClick={()=>{
    setBusy(true)
    void m.preserveDraft(note).then(done=>{
      if(done && close) m.setPopup(null)
    }).catch(fail).finally(()=>setBusy(false))
  }}>保留为私密副本</button>
}

export function Answer({doc,question,index,essay=false}:{doc:Doc;question:string;index:number;essay?:boolean}) {
  const m = useReader()
  const slot = 'reply-'+doc.id+'-'+index
  const original = m.notes.find(n=>(n.id===slot || n.slot===slot) && !n.deleted)
  const spareId = useRef(crypto.randomUUID())
  const [value,setValue] = useState(original?.text || '')
  const [privateNote,setPrivate] = useState(!!original?.private)
  const [saved,setSaved] = useState(!!original && !original.saveState)
  const [preview,setPreview] = useState(false)
  const latest = useRef<Note|undefined>(undefined)
  const save = useRef(m.saveNote)
  const writing = useRef(0)
  useEffect(()=>{
    if (latest.current || writing.current) return
    setValue(original?.text || '')
    setPrivate(!!original?.private)
    setSaved(!!original && !original.saveState)
  },[original])
  const saveNow = () => {
    const note = latest.current
    if (!note) return
    latest.current = undefined
    writing.current++
    void save.current(note).then(()=>{
      if (!latest.current && writing.current===1) setSaved(true)
    }).catch(e=>{
      if(!latest.current && writing.current===1 && !(e instanceof RequestError && e.status===409)) latest.current=note
      fail(e)
    }).finally(()=>{writing.current--})
  }
  useEffect(() => {
    const timer = window.setInterval(saveNow,850)
    const detach=onFlush(saveNow)
    window.addEventListener('pagehide',saveNow)
    return () => {
      clearInterval(timer)
      detach()
      window.removeEventListener('pagehide',saveNow)
      saveNow()
    }
  }, [])
  const change = (text:string, secret:boolean) => {
    setValue(text)
    setPrivate(secret)
    setSaved(false)
    const id = original?.id || (m.notes.some(n=>n.id===slot) ? spareId.current : slot)
    latest.current = { ...newNote(doc.id,essay?'essay':'answer'), ...original, id, slot,
      title:original?.title || question, text,private:secret,deleted:false }
    if (secret !== privateNote) saveNow()
  }
  return <div className="answer">
    {!essay && <p className="question-text">{question}</p>}
    {preview ? <Markdown text={value}/> : <textarea aria-label={question} value={value} onChange={e=>change(e.target.value,privateNote)}
      onBlur={saveNow} rows={essay?11:4} placeholder={essay?'写下你的判断、论据和仍待核对的问题…':'试着用自己的话回答…'} />}
    <div className="button-row">
      <label className="inline-check"><input type="checkbox" checked={privateNote} onChange={e=>change(value,e.target.checked)}/>私密</label>
      {original?.saveState==='conflict'?<KeepDraft note={original}/>:
        <span className="small muted">{original?.saveState==='failed'?'尚未保存':saved?'已保存':value?'保存中…':''}</span>}
      <span className="spacer"/>
      <button onClick={()=>setPreview(!preview)}>{preview?'编辑':'预览'}</button>
      <button onClick={()=>m.open('summary',doc.id==='ch13'?'ch'+String(index+1).padStart(2,'0'):doc.id)}>查看依据</button>
      {essay && !value && <button onClick={()=>change('## 我的判断\n\n\n## 理论与原文依据\n\n\n## 反方观点与回应\n\n\n## 结论与待核对的问题\n\n',privateNote)}>插入写作提纲</button>}
      <button onClick={()=>{saveNow();m.ask('请结合原著帮我梳理这个问题'+(value && !privateNote?'，并点评我的回答':'')+'。'+question,'',doc.id)}}>
        <MessagesSquare size={15}/>请教导师</button>
    </div>
  </div>
}

export function StudyControls({id}:{id:string}) {
  const m = useReader()
  const state = m.progress[id] || {}
  const review = m.reviews[id]
  return <div className="study-controls">
    <label>掌握程度
      <select aria-label="掌握程度" value={state.mastery || ''} onChange={e=>m.updateProgress(id,{mastery:e.target.value})}>
        <option value="">未评价</option>
        {['尚有疑问','基本理解','已经掌握'].map(s => <option key={s}>{s}</option>)}
      </select>
    </label>
    <button aria-pressed={!!state.reread} onClick={()=>m.updateProgress(id,{reread:!state.reread})}>
      <RotateCcw size={15}/>{state.reread?'已标重读':'需要重读'}</button>
    <button aria-pressed={!!review?.enabled} onClick={()=>void m.review(id,0,!review?.enabled).catch(fail)}>
      <BookMarked size={15}/>{review?.enabled?'已加入复习':'加入复习'}</button>
  </div>
}

export function ChapterReview({doc}:{doc:Doc}) {
  const m = useReader()
  return <>
    {doc.recap && <div className="recap-text"><span className="mini-label">本章要点 · 阅读提示</span>{doc.recap}</div>}
    {!!doc.concepts?.length && <div className="chiplist">{doc.concepts.map(id=><button className="chip" key={id} onClick={()=>m.inspect({doc:id,i:0})}>{m.lib.docs[id].title}</button>)}</div>}
    {doc.questions?.map((q,i)=><div key={doc.id+i}>
      <span className="mini-label question-origin">{doc.kind==='term'?'独立概念 · 自测':doc.id==='ch13'?chapterLabel(i+1)+' · 读本自测':i?'第十三章 · 读本自测':'阅读清单 · 章后题'}</span>
      <Answer doc={doc} index={i} question={q}/>
      {doc.kind==='term' && doc.answer && <details className="contents">
        <summary>核对参考要点</summary><p>{doc.answer}</p>
        <div className="button-row">
          <button aria-pressed={m.progress[doc.id]?.needsPractice===true} onClick={()=>m.assessTerm(doc.id,false)}>仍需练习</button>
          <button aria-pressed={m.progress[doc.id]?.needsPractice===false} onClick={()=>m.assessTerm(doc.id,true)}>已能解释</button>
        </div>
      </details>}
    </div>)}
    {!doc.questions?.length && doc.kind !== 'essay' && <button className="text-action" onClick={()=>m.ask('请结合这部分内容，提出两个适合我思考的复习问题。',doc.title,doc.id)}>请导师拟两道复习题</button>}
  </>
}

export function EndPanel({doc,compact=false,paged=false}:{doc:Doc;compact?:boolean;paged?:boolean}) {
  const m = useReader()
  const sequence = doc.round ? m.readingRounds[doc.round-1].groups.flatMap(g=>g.ids) : []
  const sameRound = sequence[sequence.indexOf(doc.id)+1]
  const next = sameRound || (doc.round && doc.round < 4 ? m.readingRounds[doc.round].groups[0].ids[0] : '')
  const done = !!m.progress[doc.id]?.done
  if (compact) return <div className="compact-end"><button onClick={()=>m.go(doc.id)}>打开全文 <ArrowRight size={15}/></button></div>
  return <footer className="end-panel" data-end={doc.id}>
    {doc.kind==='term' && <button className="text-action" onClick={()=>m.inspect({doc:doc.id,i:0})}>查看概念关系与原著出处 <ArrowRight size={15}/></button>}
    {!!doc.terms?.length && <details><summary>相关独立概念 · 已掌握 {doc.terms.filter(id=>m.progress[id]?.mastery==='已经掌握').length} / {doc.terms.length}<ChevronDown size={16}/></summary>
      <div className="chiplist">{doc.terms.map(id=><button key={id} className="chip" onClick={()=>m.inspect({doc:id,i:0})}>{m.lib.docs[id].title} · {m.progress[id]?.mastery || '未评价'}</button>)}</div>
    </details>}
    {doc.kind==='essay' && !paged && <Answer doc={doc} index={0} question={doc.title} essay/>}
    {doc.kind!=='essay' && !paged && <details>
      <summary>{doc.questions?.length?'阅读回顾与自测':'阅读回顾'}<ChevronDown size={16}/></summary>
      <ChapterReview doc={doc}/>
    </details>}
    {paged && <button className="text-action" onClick={()=>m.open('practice',doc.id)}>{doc.kind==='essay'?'书写我的分析':'复习与自测'}</button>}
    <StudyControls id={doc.id}/>
    <div className="finish-row">
      <button className="quiet" onClick={()=>m.updateProgress(doc.id,{done:!done})}>
        {done ? <CircleCheck size={17}/> : <Check size={17}/>}{done?'已读完 · 撤销':'标为已读'}</button>
      {next ? <button className="primary" onClick={()=>{
        m.updateProgress(doc.id,{done:true})
        m.go(next)
      }}>{done?'继续':'读完并继续'} · {m.lib.docs[next].title}<ArrowRight size={16}/></button> :
        <button className="primary" onClick={()=>m.open('plan')}>回到阅读计划</button>}
    </div>
  </footer>
}

type GroupProps = {
  doc:Doc; blocks:Block[]; lib:Library; notes:Note[]; tips:boolean; split:boolean; destination:Place
}

export const Paragraphs = memo(function Paragraphs({doc,blocks,lib,notes,tips,split,destination}:GroupProps) {
  const rendered = useMemo(()=>renderBlocks(doc,blocks,lib,notes,tips,split,
    destination.doc===doc.id ? destination : undefined),[doc,blocks,lib,notes,tips,split,destination])
  const root = useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const node = root.current
    if(!node) return
    const math: Text[] = []
    const formula = /(\$\$?[^$\s][^$\n]*?(?<!\s)\$\$?)/g
    const walker = document.createTreeWalker(node,NodeFilter.SHOW_TEXT)
    while(walker.nextNode()) {
      const text=walker.currentNode as Text
      if(text.data.match(formula) && !text.parentElement?.closest('code,pre,.formula')) math.push(text)
    }
    if(!math.length) return
    let active = true
    void Promise.all([import('katex'),import('katex/dist/katex.min.css')]).then(([k])=>{
      if(!active) return
      math.forEach(p=>{
        const chunks = p.data.split(formula)
        p.replaceWith(...chunks.map((part,index)=>{
          if(index%2===0) return part
          const span = document.createElement('span')
          span.className='formula'
          const source=document.createElement('span')
          source.className='formula-source'
          source.textContent=part
          const display=document.createElement('span')
          display.className='formula-render'
          k.default.render(part.replace(/^\$+|\$+$/g,''),display,{throwOnError:false,displayMode:part.startsWith('$$'),trust:false})
          span.append(source,display)
          return span
        }))
      })
    }).catch(fail)
    return ()=>{ active=false }
  },[rendered])
  return <div className="article-body" ref={root}>
    {rendered.map(({block,html})=><div className={'paragraph block-'+block.kind} key={block.i}
      data-block={block.i} data-hash={block.hash} data-doc={doc.id} data-unit={block.unit} data-start={block.start}
      data-page={block.page} data-chapter={block.chapter} data-line={block.line} data-footnote-body={block.footnote}>
      {block.kind === 'table' && <button className="zoom-table" title="放大表格" aria-label="放大表格"><Maximize2 size={16}/></button>}
      <div className="block-content" dangerouslySetInnerHTML={{__html:html}}/>
    </div>)}
  </div>
})

export function SelectionTools() {
  const m = useReader()
  const s = m.selection
  const toolbar = useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const box=toolbar.current
    if (!box || !s) return
    const fit=()=>{
      const {width,height}=box.getBoundingClientRect()
      const x=Math.max(10,Math.min(window.innerWidth-width-10,s.x-width/2))
      const y=s.y>height+16?s.y-height-10:s.y+34
      box.style.left=x+'px'
      box.style.top=Math.max(8,Math.min(y,window.innerHeight-height-8))+'px'
    }
    fit()
    window.addEventListener('resize',fit)
    return ()=>window.removeEventListener('resize',fit)
  },[s])
  if(!s) return null
  const actions = [
    ['underline','划线'],['double','定义'],['highlight','重点'],['star','收藏'],['note','批注'],['question','疑问'],['correction','纠错'],
  ]
  return <div ref={toolbar} className="selection-tools" role="toolbar" aria-label="选段工具"
    onMouseDown={e=>e.preventDefault()}>
    {actions.map(([id,name])=><button key={id} aria-label={noteKinds[id]} onClick={()=>void m.mark(id,s).catch(fail)}>{name}</button>)}
    <i/>
    <button onClick={()=>m.search(s.quote.slice(0,100),'concepts')}>查概念</button>
    <button onClick={()=>m.search(s.quote.slice(0,130),'books')}>查原文</button>
    <button onClick={()=>m.split(undefined,s.quote.slice(0,40))}>对照</button>
    <button onClick={()=>m.ask('请解释这段话。',s.quote,s.loc.doc)}>问导师</button>
    <button aria-label="关闭选段工具" onClick={()=>{m.setSelection(undefined);window.getSelection()?.removeAllRanges()}}><X size={14}/></button>
  </div>
}

export function Outline({doc}:{doc:Doc}) {
  const m=useReader()
  const [query,setQuery] = useState('')
  const current = doc.toc.findLast(t=>t.i<=m.currentIndex)
  return <>
    <div className="subhead"><ListTree size={18}/>{doc.title}</div>
    {doc.toc.length > 15 && <input className="filter" placeholder="查找本篇小节" value={query} onChange={e=>setQuery(e.target.value)}/>}
    <div className="link-list">
      <button onClick={()=>m.go({doc:doc.id,i:0})}>回到篇首</button>
      {doc.toc.filter(t=>t.title.includes(query)).map((s,n)=>
        <button key={n} className={(s.level===3?'sub ':'')+(s===current?'on':'')}
          onClick={()=>m.go({doc:doc.id,i:s.i,dy:34})}>{s.title}</button>)}
    </div>
    <div className="button-row"><button onClick={()=>void m.mark('bookmark').catch(fail)}><Bookmark size={15}/>保存此处</button>
      <button onClick={()=>m.open('practice',doc.id)}><FileText size={15}/>回顾</button>
      <button onClick={()=>{m.edit({...newNote(doc.id,'correction'),loc:m.cursor.current});notice('可附上原段落及修订意见')}}><Plus size={15}/>纠错</button></div>
  </>
}
