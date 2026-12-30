import { useLayoutEffect, useRef } from 'react'
import { ArrowUpRight, BookOpen, ChevronDown, ChevronRight, CircleCheck, MessagesSquare, Network, RotateCcw, SquarePen } from 'lucide-react'
import { StudyControls } from './Article'
import { getBook, newNote, sectionAt, type Doc, type Place } from './model'
import { NoteList } from './Notes'
import { useReader } from './state'
import './termReader.css'

export function TermLinks({ids=[],title='关联术语',authors=false,onSource}:{ids?:string[];title?:string;authors?:boolean;onSource?:(place:Place)=>void}) {
  const m=useReader()
  const terms=ids.map(id=>m.lib.docs[id]).filter(doc=>doc?.kind==='term')
  if (!terms.length) return null
  return <section className="lookup-section term-links">
    <h3>{title}{authors && <span className="small muted">　已掌握 {terms.filter(t=>m.progress[t.id]?.mastery==='已经掌握').length} / {terms.length}</span>}</h3>
    <div className="chiplist">{terms.map(term=><button className="chip" key={term.id} data-term-link={term.id}
      onClick={()=>onSource?onSource({doc:term.id,i:0}):m.inspect({doc:term.id,i:0,snippet:m.preview?.snippet})}>
      {term.title}{authors && term.author && <span>{term.senseBook || term.author}</span>}
    </button>)}</div>
  </section>
}

export type TermView = { top:number; answerOpen:boolean; routeOpen:boolean }

export function TermCard({doc,autoFocus=false,view,onView}:{
  doc:Doc;autoFocus?:boolean;view?:TermView;onView?:(view:TermView)=>void
}) {
  const m=useReader()
  const body=useRef<HTMLDivElement>(null)
  const heading=useRef<HTMLHeadingElement>(null)
  const answer=useRef<HTMLDetailsElement>(null)
  const routeList=useRef<HTMLDetailsElement>(null)
  const initialView=useRef(view)
  const book=getBook(m.lib,doc.book)
  const byline=[doc.author || book?.author,book?.title].filter(Boolean).join(' · ')
  const aliases=doc.aliases?.filter(alias=>alias.trim()!==doc.title) || []
  const notes=m.notes.filter(note=>!note.deleted && note.doc===doc.id)
  const senses=(doc.senses || []).map(id=>m.lib.docs[id]).filter(term=>term?.kind==='term')
  const topics=(doc.topics || []).map(id=>m.lib.docs[id]).filter(topic=>topic?.kind==='concept')
  const links=(doc.links || []).filter(link=>m.lib.docs[link.to])
  const incoming=Object.values(m.lib.docs).flatMap(d=>d.links?.filter(l=>l.to===doc.id)
    .map(l=>({from:d,type:l.type})) || [])
  const claims=m.claims.filter(c=>c.terms?.includes(doc.id))
  const practice=m.progress[doc.id]?.needsPractice
  const snippet=m.preview?.doc===doc.id ? m.preview.snippet : undefined
  const route=m.lib.study?.routes.find(group=>group.steps.includes(doc.id))
  const step=route?.steps.indexOf(doc.id) ?? -1
  const examples=m.lib.study?.cases.filter(item=>item.readings.some(r=>r.terms.includes(doc.id)))

  useLayoutEffect(()=>{
    const previous=initialView.current
    if (answer.current && previous) answer.current.open=previous.answerOpen
    if (routeList.current && previous) routeList.current.open=previous.routeOpen
    if (body.current && previous) body.current.scrollTop=previous.top
    if (autoFocus) (previous?.top ? body.current : heading.current)?.focus({preventScroll:true})
  },[autoFocus])

  function saveView() {
    if (body.current) onView?.({top:body.current.scrollTop,answerOpen:!!answer.current?.open,routeOpen:!!routeList.current?.open})
  }

  function open(id:string) {
    saveView()
    m.inspect({doc:id,i:0,snippet})
  }

  function tutor(example:boolean) {
    saveView()
    // The definition, passage, claim and literal quote have their own preview checkboxes.
    const detail=[doc.distinction, doc.example ? `例子\n${doc.example}` : ''].filter(Boolean).join('\n')
    const question=example ? `请给“${doc.title}”另举一个贴近日常的例子，并说明这个例子如何对应原义。` :
      `请结合作者的理论解释“${doc.title}”，并指出容易混淆的用法。`
    m.ask(question,detail,doc.id)
  }

  return <div className="pane-content term-card" data-term-card={doc.id} ref={body}
    tabIndex={-1} aria-label={doc.title} onScroll={saveView}>
    <div className="term-card-intro">
      {byline && <div className="term-card-byline"><BookOpen size={14}/>{byline} · 知识库整理</div>}
      <h2 ref={heading} tabIndex={-1}>{doc.title}</h2>
      {doc.definition && <p className="definition">{doc.definition}</p>}
      {!!aliases.length && <details className="term-aliases"><summary>别名与译名 · {aliases.length}</summary><p>{aliases.join(' · ')}</p></details>}
      <div className="term-card-actions">
        <button onClick={()=>tutor(false)}><MessagesSquare size={15}/>请导师解释</button>
        <button onClick={()=>tutor(true)}>请导师举例</button>
        <button title="知识关系图" aria-label="知识关系图" onClick={()=>m.open('knowledge','graph:'+doc.id)}><Network size={16}/></button>
      </div>
    </div>

    {(doc.example || doc.distinction) && <div className="term-explanation">
      {doc.example && <section><h3>例子</h3><p>{doc.example}</p></section>}
      {doc.distinction && <section><h3>易混辨析</h3><p>{doc.distinction}</p></section>}
      {examples?.map(item=><button className="text-action term-case-link" key={item.id}
        data-case-link={item.id} onClick={()=>{saveView();m.open('knowledge','matrix:'+item.id)}}>
        案例对读 · {item.label}<ChevronRight size={15}/>
      </button>)}
    </div>}

    {!!doc.citations?.length && <section className="term-card-section">
      <h3>原文出处</h3>
      <div className="term-sources">{doc.citations.map((citation,index)=>{
        const source=m.lib.docs[citation.doc]
        if (!source) return null
        const unit=citation.unit || sectionAt(source,citation.i)
        const page=citation.page && !unit.includes('文件页序') ? `文件页序 ${citation.page}` : ''
        const location=[source.title,unit,page].filter(Boolean).join(' · ')
        return <div className="term-source" key={index}>
          <blockquote>{citation.quote}</blockquote>
          <button className="text-action" data-term-source={index} title={location} onClick={()=>{
            saveView()
            m.inspect(citation)
          }}><span>{location}<small>查看原文</small></span><ArrowUpRight size={15}/></button>
        </div>
      })}</div>
    </section>}

    {route && <section className="term-card-section study-route">
      <h3>建议阅读顺序</h3>
      <p>{route.title}</p>
      <div className="route-neighbors">
        {step>0 && <button data-route="previous" onClick={()=>open(route.steps[step-1])}>
          <small>先读</small>{m.lib.docs[route.steps[step-1]].title}
        </button>}
        {step+1<route.steps.length && <button data-route="next" onClick={()=>open(route.steps[step+1])}>
          <small>接着读</small>{m.lib.docs[route.steps[step+1]].title}
        </button>}
      </div>
      <details ref={routeList} onToggle={saveView}>
        <summary>本组概念 · 第 {step+1} / {route.steps.length} 项</summary>
        <ol>{route.steps.map(id=><li key={id}>
          <button onClick={()=>open(id)} disabled={id===doc.id} aria-current={id===doc.id?'step':undefined}>
            {m.lib.docs[id].title}<small>{m.progress[id]?.mastery || '未评价'}</small>
          </button>
        </li>)}</ol>
      </details>
    </section>}

    {!!senses.length && <section className="term-card-section">
      <h3>同词辨析</h3>
      {senses.map(sense=>{
        const other=getBook(m.lib,sense.book)
        const source=[sense.author || other?.author,other?.title].filter(Boolean).join(' · ')
        return <button className="term-sense" key={sense.id} data-term-sense={sense.id} onClick={()=>open(sense.id)}>
          <span><strong>{source || sense.title}</strong><span>{sense.definition}</span></span>
          <ArrowUpRight size={15}/>
        </button>
      })}
    </section>}

    {!!topics.length && <section className="term-card-section">
      <h3>所属主题</h3>
      <div className="chiplist">{topics.map(topic=><button className="chip" key={topic.id} data-term-topic={topic.id}
        onClick={()=>open(topic.id)}>{topic.title}</button>)}</div>
    </section>}

    {!!claims.length && <section className="term-card-section">
      <h3>相关命题</h3>
      {claims.map(claim=><details key={claim.id} className="contents">
        <summary>{claim.topic}<ChevronDown size={15}/></summary>
        <p>{claim.proposition}</p>
        {claim.anchors.map(a=>a.locations.map((loc,i)=><button className="text-action" key={a.id+i}
          onClick={()=>{saveView();m.inspect({...loc,quote:a.quote})}}>
          核对引文 · {a.quote.slice(0,15)}{a.quote.length>15?'…':''}{a.locations.length>1?' · 候选 '+(i+1):''}
        </button>))}
      </details>)}
    </section>}

    {(links.length>0 || incoming.length>0) && <section className="term-card-section">
      <h3>术语关系</h3>
      <ul className="term-relations">{links.map(link=>{
        const other=m.lib.docs[link.to]
        return <li key={link.type+':'+link.to}><button className="term-relation" onClick={()=>open(other.id)}>
          <span className="term-relation-type">{link.type}</span><span>{other.title}{other.author && <small>{other.author}</small>}</span>
          <ArrowUpRight size={14}/>
        </button></li>
      })}{incoming.map(({from,type})=><li key={from.id+':'+type}>
        <button className="term-relation" onClick={()=>open(from.id)}>
          <span>{from.title}</span><span className="term-relation-type">{type} · {doc.title}</span><ArrowUpRight size={14}/>
        </button>
      </li>)}</ul>
    </section>}

    {(doc.question || doc.answer) && <section className="term-card-section term-practice">
      <div className="term-section-heading"><h3>自测</h3>
        <span className="term-practice-status" role="status">{practice===true?'待巩固':practice===false?'已自评答对':''}</span>
      </div>
      {doc.question && <p>{doc.question}</p>}
      {doc.answer && <details ref={answer} onToggle={saveView}>
        <summary>查看参考答案 <ChevronDown size={15}/></summary>
        <p>{doc.answer}</p>
        <div className="term-card-actions" aria-label="自评结果">
          <button data-term-assess="correct" aria-pressed={practice===false} onClick={()=>m.assessTerm(doc.id,true)}><CircleCheck size={15}/>我答对了</button>
          <button data-term-assess="practice" aria-pressed={practice===true} onClick={()=>m.assessTerm(doc.id,false)}><RotateCcw size={15}/>我还需练习</button>
        </div>
      </details>}
    </section>}

    <section className="term-card-section term-study">
      <h3>笔记与复习</h3>
      <div className="term-card-actions">
        <button onClick={()=>m.edit(newNote(doc.id,'note'))}><SquarePen size={15}/>写笔记</button>
        <button onClick={()=>m.edit(newNote(doc.id,'question'))}>记录疑问</button>
      </div>
      {!!notes.length && <NoteList items={notes}/>}
      <StudyControls id={doc.id}/>
    </section>
  </div>
}
