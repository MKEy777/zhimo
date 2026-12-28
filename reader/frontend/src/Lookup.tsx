import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, BookOpen, ChevronRight, Columns2, ExternalLink, ListTree, Network, PanelRightClose, Search, SquarePen, X } from 'lucide-react'
import { useReader } from './state'
import { getBook, kinds, newNote, openReference, sectionAt, titleOf, type Claim, type Doc, type Place } from './model'
import { ReadingPane } from './ReadingPane'
import { NoteList } from './Notes'
import { Tutor } from './Tutor'
import { StudyControls } from './Article'
import { TermCard, TermLinks, type TermView } from './TermCard'

export const voiceNames:Record<string,string>={author:'作者观点',reported:'作者转述',gloss:'研究概括'}

export function ConceptLinks({ids=[],title}:{ids?:string[];title:string}) {
  const m=useReader()
  if (!ids.length) return null
  return <section className="lookup-section">
    <h3>{title}</h3>
    <div className="chiplist">{ids.map(id=>
      <button key={id} className="chip" title={m.lib.docs[id]?.definition} onClick={()=>m.inspect({doc:id,i:0})}>{m.lib.docs[id]?.title}</button>)}</div>
  </section>
}

export function ClaimRow({claim,split=false,onSource}:{claim:Claim;split?:boolean;onSource?:(place:Place)=>void}) {
  const m=useReader()
  const b=getBook(m.lib,claim.book)
  return <details className="claim" data-claim={claim.book+':'+claim.id}>
    <summary>
      <span><span className="mini-label">{b?.title} · {voiceNames[claim.voice]}</span>{claim.topic}</span>
      <ChevronRight size={15}/>
    </summary>
    <p>{claim.proposition}</p>
    {!!claim.premises?.length && <p><b>前提　</b>{claim.premises.join('。')}</p>}
    {claim.argument && <p><b>论证　</b>{claim.argument}</p>}
    {claim.scope && <p><b>范围　</b>{claim.scope}</p>}
    {claim.counter && <p><b>边界　</b>{claim.counter}</p>}
    {claim.anchors.map(a=><div className="source-quote" key={a.id}>
      <p>「{a.quote}」</p>
      {a.locations.map((p,i)=>{
        const loc={...p, quote:a.quote, nth:p.nth ?? 0}
        return <button key={i} onClick={()=>onSource?onSource(loc):split?m.split(loc):m.inspect(loc)}>
          <span>{a.locations.length>1?'候选 '+(i+1)+' · ':''}{p.unit || a.section || '查看原文'}{locationLabel(p)}{a.corrected?' · 已校正':''}</span><ArrowUpRight size={14}/>
        </button>
      })}
    </div>)}
    <TermLinks ids={claim.terms} onSource={onSource}/>
  </details>
}

export function relatedClaims(doc:Doc, claims:Claim[]) {
  const evidence=doc.evidence || []
  if(doc.kind==='essay') return claims.filter(c=>evidence.includes(c.book+':'+c.id))
  if(doc.kind==='concept') {
    const ranked=claims.filter(c=>doc.books?.includes(c.book)).map(c=>{
      let score = c.concepts.includes(doc.id)?3:0
      if(evidence.includes(c.book+':'+c.id)) score+=100
      const combined = c.topic+c.argument+c.proposition
      for(const term of doc.aliases || []) {
        if(c.topic.includes(term)) score+=6
        if(combined.includes(term)) score+=2
      }
      for(const source of doc.sources||[]) {
        if(c.anchors.some(a=>a.section && source.section.includes(a.section))) score+=2
        if(c.anchors.some(a=>a.quote && source.take.includes(a.quote))) score+=3
      }
      for(let n=0;n<doc.title.length-1;n++) if(combined.includes(doc.title.slice(n,n+2))) score++
      return {c,score}
    })
    return ranked.filter(r=>r.score>0).sort((a,b)=>b.score-a.score).slice(0,6).map(r=>r.c)
  }
  if(doc.book) return claims.filter(c=>c.book===doc.book)
  const courseConcepts=new Set(doc.concepts)
  return claims.filter(c=>c.concepts.some(v=>courseConcepts.has(v))).slice(0,18)
}

function ConceptSummary({doc}:{doc:Doc}) {
  const m=useReader()
  const [full,setFull]=useState(false)
  const claims=useMemo(()=>relatedClaims(doc,m.claims),[doc,m.claims])
  if(full) return <>
    <div className="pane-toolbar"><button onClick={()=>setFull(false)}><ArrowLeft size={15}/>返回摘要</button></div>
    <ReadingPane destination={m.preview!} compact/>
  </>
  return <div className="pane-content concept-preview">
    <div className="mini-label">{doc.group} · 概念卡</div>
    <h2>{doc.title}</h2>
    <p className="definition">{doc.definition}</p>
    <div className="button-row">
      <button className="text-action" onClick={()=>setFull(true)}>完整概念 <ChevronRight size={14}/></button>
      <button onClick={()=>m.ask('能举个例子解释这个概念吗？',doc.title+'。'+doc.definition,doc.id)}>请导师举例</button>
      <button title="知识关系图" aria-label="知识关系图" onClick={()=>m.open('knowledge','graph:'+doc.id)}><Network size={16}/></button>
    </div>
    <TermLinks ids={doc.terms} title="主题下的术语" authors/>
    {doc.sources?.[0]?.take && <section className="lookup-section">
      <h3>如何理解</h3><p>{doc.sources[0].take}</p>
      <details className="contents"><summary>理论机制与前提<ChevronRight size={15}/></summary><p>{doc.mechanism}</p></details>
      <details className="contents"><summary>适用范围<ChevronRight size={15}/></summary><p>{doc.boundary}</p></details>
    </section>}
    <ConceptLinks title="分歧与对照" ids={doc.conflicts}/>
    <section className="lookup-section">
      <h3>著作与出处</h3>
      {doc.sources?.map((s,i)=>{
        const book=getBook(m.lib,s.book)
        return <div key={i} className="source-item">
          <strong>{book?.title || s.book}</strong>
          {i>0 && <p>{s.take}</p>}
          <span className="muted small">{s.section.replace('§','')}</span>
          <div className="button-row">
            {book && <button onClick={()=>m.search(doc.aliases?.[0] || doc.title,'book:'+book.id)}><Search size={14}/>查原著</button>}
            {book?.note && <button onClick={()=>m.inspect({doc:book.note,i:0})}>单书笔记</button>}
          </div>
        </div>
      })}
    </section>
    {!!claims.length && <section className="lookup-section"><h3>相关命题与原文</h3>
      {claims.map(c=><ClaimRow key={c.book+c.id} claim={c}/>)}</section>}
    <ConceptLinks title="上游概念" ids={doc.upstream}/>
    <ConceptLinks title="下游概念" ids={doc.downstream}/>
    <ConceptLinks title="相关概念" ids={doc.related?.filter(id=>!doc.conflicts?.includes(id) && !doc.upstream?.includes(id) && !doc.downstream?.includes(id))}/>
    {doc.parent && <button className="text-action" onClick={()=>m.go(doc.parent!)}>回到读本 · {m.lib.docs[doc.parent].title}<ArrowUpRight size={15}/></button>}
    <section className="lookup-section">
      <h3>我的笔记与疑问</h3>
      <div className="button-row">
        <button onClick={()=>m.edit(newNote(doc.id,'note'))}><SquarePen size={15}/>写笔记</button>
        <button onClick={()=>m.edit(newNote(doc.id,'question'))}>记录疑问</button>
      </div>
      {m.notes.some(n=>!n.deleted && n.doc===doc.id) &&
        <NoteList items={m.notes.filter(n=>!n.deleted && n.doc===doc.id)}/>}
    </section>
    <StudyControls id={doc.id}/>
  </div>
}

export function Resources({doc}:{doc:Doc}) {
  const m=useReader()
  const related=useMemo(()=>relatedClaims(doc,m.claims),[doc,m.claims])
  const book=getBook(m.lib,doc.book)
  const books=m.lib.books.filter(b=>doc.books?.includes(b.id) || doc.book===b.id)
  const refs=doc.chapters || book?.chapters || []
  if (doc.kind==='term') return <TermCard key={doc.id} doc={doc}/>
  return <div className="pane-content">
    <div className="mini-label">{kinds[doc.kind]}</div>
    <h2>{doc.title}</h2>
    <div className="button-row">
      {doc.toc.length>0 && <button onClick={()=>m.open('outline',doc.id)}><ListTree size={15}/>篇内目录</button>}
      {!doc.id.startsWith('custom') && <button onClick={()=>m.search('','doc:'+doc.id)}><Search size={15}/>篇内查找</button>}
      {doc.kind!=='book' && doc.kind!=='essay' && <button onClick={()=>m.open('raw',doc.id)}>源文档</button>}
    </div>
    {doc.kind==='concept' && <>
      <TermLinks ids={doc.terms} title="主题下的术语" authors/>
      <ConceptLinks title="对照概念" ids={doc.conflicts}/>
      <ConceptLinks title="相关概念" ids={doc.related}/>
    </>}
    {doc.id==='ch00' && <section className="lookup-section">
      <h3>四个阅读主题</h3>
      {m.lib.rounds[1].groups.map((g,n)=><button key={n} className="resource-link" onClick={()=>m.inspect({doc:'map'+(n+1),i:0})}>{g.title}<ChevronRight size={16}/></button>)}
    </section>}
    {doc.kind==='essay' && <section className="lookup-section">
      <h3>检验另一种解释</h3>
      <p>{doc.challenge || '如果结论相反，应该能观察到哪些现象？找一段能支持这种解释的原文。'}</p>
      <button className="text-action" onClick={()=>m.search('','books')}>检索原著 <Search size={14}/></button>
    </section>}
    {doc.kind!=='essay' && <ConceptLinks title="本篇概念" ids={doc.concepts}/>}
    {!!books.length && <section className="lookup-section">
      <h3>相关著作</h3>
      {books.map(b=><div key={b.id} className="source-item">
        <button className="resource-link" onClick={()=>m.open('library',b.id)}>{b.title}<ChevronRight size={15}/></button>
        <div className="button-row">{b.note && <button onClick={()=>m.inspect({doc:b.note,i:0})}>单书笔记</button>}
        {b.docs.map((id,n)=><button key={id} onClick={()=>m.inspect({doc:id,i:0})}>{b.docs.length>1?'卷 '+(n+1):'原文'}</button>)}</div>
      </div>)}
    </section>}
    {!!refs.length && <section className="lookup-section"><h3>关联章节</h3>{refs.map(id=>
      <button className="resource-link" key={id} onClick={()=>m.inspect({doc:id,i:0})}>{m.lib.docs[id].title}<ChevronRight size={14}/></button>)}</section>}
    {!!related.length && <section className="lookup-section">
      <h3>相关命题与原文</h3>
      {related.map(c=><ClaimRow key={c.book+c.id} claim={c}/>)}
    </section>}
    {doc.kind==='essay' && <ConceptLinks title="相关理论" ids={doc.concepts}/>}
    <div className="button-row">
      <button className="text-action" onClick={()=>m.open('knowledge','matrix')}>跨书对照 <ArrowUpRight size={15}/></button>
      <button onClick={()=>m.open('practice',doc.id)}>自测与回顾</button>
    </div>
    <StudyControls id={doc.id}/>
  </div>
}

function DocPicker() {
  const m=useReader()
  const [term,setTerm]=useState(m.term)
  const [type,setType]=useState('')
  const personal=type==='personal'
  const notes=personal ? m.notes.filter(n=>!n.deleted &&
    [n.text,n.title,n.quote,n.tags?.join(' '),m.lib.docs[n.doc]?.title].join(' ').toLowerCase().includes(term.toLowerCase())) : []
  const docs=Object.values(m.lib.docs).filter(d=>(!type || type===d.kind) &&
    (d.title+' '+(d.aliases||[]).join(' ')+' '+(d.author||'')).includes(term))
  return <div className="pane-content">
    <h2>选择对照资料</h2>
    <input type="search" value={term} placeholder={personal?'搜索个人笔记、摘录、标签':'搜索书名、作者或概念'} onChange={e=>setTerm(e.target.value)}/>
    <div className="chiplist">
      {['','book','chapter','concept','term','map','note'].map(t=>
        <button className={'chip '+(type===t?'on':'')} key={t} onClick={()=>setType(t)}>{kinds[t as Doc['kind']] || '全部'}</button>)}
      <button className={'chip '+(personal?'on':'')} onClick={()=>setType('personal')}>个人笔记</button>
    </div>
    <div className="link-list">{docs.map(d=><button key={d.id} onClick={()=>m.split(m.progress[d.id]?.pos || {doc:d.id,i:0})}>
      <span className="muted">{kinds[d.kind]}</span>{titleOf(d)}</button>)}</div>
    {personal && <div className="link-list">{notes.map(n=>
      <button key={n.id} onClick={()=>m.split(undefined,'',n.id)}>
        <span className="muted">{n.private?'私密 · ':''}{titleOf(m.lib.docs[n.doc])}</span>
        {(n.title || n.text || n.quote || '书签').slice(0,80)}
      </button>)}</div>}
    {!docs.length && !notes.length && <div className="empty">没有匹配的资料</div>}
  </div>
}

function locationLabel(p:Place) {
  if (p.page && !p.unit?.includes('文件页序')) return ' · 文件页序 '+p.page
  if (p.chapter && !p.unit?.includes('文件章节序')) return ' · 文件章节序 '+p.chapter
  return ''
}

export function KnowledgePane() {
  const m=useReader()
  const pos=m.panel==='compare'?m.compare:m.preview
  const doc=pos && m.lib.docs[pos.doc]
  const current=useRef<Place | undefined>(undefined)
  const pane=useRef<HTMLElement>(null)
  const termViews=useRef(new Map<string,TermView>())
  const [originalIndex,setOriginalIndex]=useState(0)
  useEffect(()=>{current.current=pos; setOriginalIndex(pos?.i || 0)},[pos])
  const split=m.panel==='compare'
  const note=split && !doc && m.prefs.compareNote && m.notes.find(n=>n.id===m.prefs.compareNote && !n.deleted)
  const selected=m.panel==='lookup'||split
  const term=selected && doc?.kind==='term' ? doc : undefined
  const label=({lookup:'查阅',notes:'本篇笔记',tutor:'学术导师',compare:'对照阅读'})[m.panel || 'lookup']
  const mentorDoc=m.lib.docs[m.mentor.doc] || m.doc
  const fromTerm=m.panel==='tutor' && doc?.kind==='term' && m.mentor.doc===doc.id
  function transfer() {
    const hit=pane.current?.querySelector<HTMLElement>('.found-text')
    if (hit && pos?.quote) {
      const view=hit.closest('.paper-scroll')!.getBoundingClientRect()
      const rect=hit.getBoundingClientRect()
      if (rect.bottom>view.top && rect.top<view.bottom) return pos
    }
    return current.current || pos!
  }
  const fromSearch=m.previewSource==='search' && !split
  const fromClaims=m.previewSource==='claims' && !split
  const fromEvidence=m.previewSource==='summary' && !split
  return <aside ref={pane} className={'knowledge-pane'+(split?' split-view':'')+(term?' term-sidebar':'')}
    aria-label={term && !split ? '术语侧栏' : label} data-term-sidebar={term?.id}>
    <header className="pane-head">
      {selected && (doc || note) && <button aria-label="返回查阅" title={fromSearch?'返回搜索结果':fromClaims?'返回核心命题':fromEvidence?'返回本篇资料':'返回'} onClick={()=>{
        if(split) m.split()
        else m.previewBack()
      }}><ArrowLeft size={18}/></button>}
      {fromTerm && <button title="返回术语" aria-label="返回术语" onClick={()=>m.show('lookup')}><ArrowLeft size={18}/></button>}
      <strong>{note?'个人笔记':term && !split?'术语':selected && doc?titleOf(doc):label}</strong>
      <span className="spacer"/>
      {selected && doc && <>
        {!split && <button title="并排对照" aria-label="并排对照" onClick={()=>m.split(transfer())}><Columns2 size={17}/></button>}
        {doc.kind==='book' && <button title="在独立窗口精读" aria-label="在独立窗口精读" onClick={()=>openReference(transfer())}><ExternalLink size={16}/></button>}
        <button title="在主栏阅读" aria-label="在主栏阅读" onClick={()=>m.go(transfer())}><ArrowUpRight size={16}/></button>
      </>}
      <button aria-label="关闭侧栏" onClick={()=>m.show(null)}><X size={19}/></button>
    </header>
    {m.panel==='lookup' && !doc && <Resources doc={m.doc} key={m.active}/>}
    {split && !doc && (note?<div className="pane-content compare-note"><NoteList items={[note]}/></div>:<DocPicker/>)}
    {term && <TermCard key={term.id} doc={term} autoFocus view={termViews.current.get(term.id)}
      onView={view=>termViews.current.set(term.id,view)}/>}
    {selected && pos && doc && !term && (!split && doc.kind==='concept' && !pos.quote && !pos.i ?
      <ConceptSummary key={doc.id} doc={doc}/> :
      <>
        <div className="pane-toolbar">
          <span className="small muted ellipsis" title={current.current?.unit}>{sectionAt(doc,originalIndex) || kinds[doc.kind]}{locationLabel(current.current || pos)}</span>
          <span className="spacer"/>
          {!!doc.toc.length && <select aria-label="跳转章节" value="" onChange={e=>{
            const p={doc:doc.id,i:Number(e.target.value),dy:26}
            if(split) m.split(p)
            else m.inspect(p,false)
          }}>
            <option value="" disabled>篇内目录</option>
            {doc.toc.map((t,n)=><option key={n} value={t.i}>{t.title}</option>)}
          </select>}
          <button aria-label="在资料中搜索" onClick={()=>m.search('','doc:'+doc.id)}><Search size={16}/></button>
        </div>
        <ReadingPane destination={pos} compact onPlace={p=>{
          current.current=p
          setOriginalIndex(p.i)
          m.configure(split ? {compare:transfer()} : {reference:transfer()})
        }}/>
      </>
    )}
    {m.panel==='notes' && <div className="pane-content">
      <div className="button-row">
        <button className="primary" onClick={()=>m.edit({...newNote(m.active,'note'),loc:m.cursor.current})}><SquarePen size={15}/>写笔记</button>
        <button onClick={()=>m.open('notes')}>全部笔记</button>
      </div>
      <NoteList items={m.notes.filter(n=>!n.deleted && n.doc===m.active)}/>
    </div>}
    {m.panel==='tutor' && <Tutor doc={mentorDoc.id} title={mentorDoc.title} seed={m.mentor.seed} selection={m.mentor.text} passage={m.mentor.passage}
      onOpen={(doc,i,quote)=>m.inspect({doc,i,quote})} onSettings={()=>m.open('settings','ai')}/>}
  </aside>
}
