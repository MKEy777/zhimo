import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, BookOpen, ChevronRight, Columns2, FileQuestion, History, LibraryBig, Network, Search } from 'lucide-react'
import { useReader, fail } from './state'
import { send } from './api'
import { blocksFor, getBook, idsOf, kinds, titleOf, type Block, type Hit, type Place, type StudyCase } from './model'
import { ClaimRow } from './Lookup'
import { StepIcon } from './Course'

const Graph = lazy(()=>import('./Graph'))

function CompareSenses({onCase}:{onCase:(id:string)=>void}) {
  const m=useReader()
  const options=useMemo(()=>{
    const rows=new Map<string, string[]>()
    for(const d of Object.values(m.lib.docs)){
      if(!d.senses?.length) continue
      for(const name of new Set([d.title,...(d.aliases||[])])){
        if(!/[\u3400-\u9fff]/.test(name)) continue
        const peers=d.senses.filter(id=>m.lib.docs[id].aliases?.includes(name))
        if(peers.length) rows.set(name,[...new Set([...(rows.get(name)||[]),d.id,...peers])])
      }
    }
    return rows
  },[m.lib])
  const [word,setWord]=useState(m.indexView.current?.word || (options.has('价值')?'价值':Array.from(options.keys())[0]))
  useEffect(()=>{if(m.indexView.current)m.indexView.current.word=word},[word,m.indexView])
  if(!word) return null
  const ids=options.get(word) || []
  const example=m.lib.study?.cases.find(item=>item.readings.filter(r=>r.terms.some(id=>ids.includes(id))).length>=2)
  return <section className="sense-matrix">
    <div className="button-row">
      <label htmlFor="compare-word">对照词</label>
      <select id="compare-word" aria-label="选择要对照的词" value={word} onChange={e=>setWord(e.target.value)}>
        {[...options].map(([term,ids])=><option key={term} value={term}>{term} · {ids.length} 种用法</option>)}
      </select>
      {example && <button className="text-action" onClick={()=>onCase(example.id)}>
        对读案例 · {example.label}<ChevronRight size={14}/>
      </button>}
    </div>
    <div className="sense-columns">
      {ids.map(id=>{
        const d=m.lib.docs[id],source=d.citations?.[0]
        return <div key={id}>
          <span className="mini-label">{d.author} · {getBook(m.lib,d.book)?.title}</span>
          <strong>{d.title}</strong><p>{d.definition}</p>
          <div className="button-row">
            <button className="text-action" onClick={()=>m.inspect({doc:id,i:0})}>概念详解 <ChevronRight size={14}/></button>
            {source && <button onClick={()=>m.inspect(source)}>核对原文 <ArrowUpRight size={14}/></button>}
          </div>
        </div>
      })}
    </div>
  </section>
}

function CaseComparison({item}:{item:StudyCase}) {
  const m=useReader()
  return <article className="case-comparison" data-case={item.id}>
    <header>
      <span className="mini-label">假设情境 · 知识库编写</span>
      <h3>{item.question}</h3>
      <p>{item.situation}</p>
    </header>
    <div className="case-readings">
      {item.readings.map(reading=>{
        const terms=reading.terms.map(id=>m.lib.docs[id])
        const book=getBook(m.lib,terms[0].book)!
        return <section key={book.id} data-reading={book.id}>
          <div className="mini-label">{book.author} · {book.title}</div>
          <p>{reading.explanation}</p>
          {terms.map(term=><div className="case-reference" key={term.id}>
            <button className="text-action" onClick={()=>m.inspect({doc:term.id,i:0})}>
              {term.title}<ChevronRight size={14}/>
            </button>
            <button data-case-source={term.id} aria-label={'核对原文 · '+term.title+' · '+book.title}
              onClick={()=>m.inspect(term.citations![0])}>原文<ArrowUpRight size={13}/></button>
          </div>)}
        </section>
      })}
    </div>
    <p className="boundary"><strong>辨析</strong>　{item.conclusion}</p>
  </article>
}

const themes = [
  {title:'价值与价格',chap:'ch02',mid:'map1',verdict:'矛盾',boundary:'两套价值尺度无法直接换算。比较两者如何解释市场价格时，需要先写明各自的起点。',
    rows:[
      ['b02','c5','商品价值量','抽象劳动与社会平均条件','社会必要劳动时间决定价值量。'],
      ['b03','c17','财物价值','需要满足的重要性与稀缺','财物的边际效用构成估价尺度。'],
    ]},
  {title:'资本与积累',chap:'ch04',mid:'map2',verdict:'修正与扩展',boundary:'皮凯蒂以增长与财富数据修正他所转述的无限积累命题。其余各行的资本口径各异，需要分别说明研究对象。',
    rows:[
      ['b02','c17','资本关系','劳动者与生产资料分离','特定生产关系赋予生产资料资本的职能。'],
      ['b04','c12','购买力基金','企业家要实现新组合','支付手段使企业家能够调动生产要素。','1'],
      ['b05','c11','可交易财富','可界定所有权的非人力资产','资产按市场价值计量，进而与收入比较。'],
      ['b08','c13','金融与生产主体','技术革命的不同阶段','两类资本的职能与行动方式会发生分化。'],
    ]},
  {title:'制度与绩效',chap:'ch09',mid:'map3',verdict:'扩展',boundary:'规则和执行机制与组织的具体选择可以联读。国家作为公正第三方的条件仍有待解释。',
    rows:[
      ['b01','c2','社会结构','现实生产关系的总和','经济结构与法权和政治形式相联系。'],
      ['b06','c1','制度与激励','人们受到正式及非正式约束','规则和实施方式塑造组织的行为。'],
      ['b07','c1','政府组织','中国地方经济发展','政府通过实际的组织和投资活动参与生产。'],
    ]},
  {title:'技术与分配',chap:'ch12',mid:'map4',verdict:'支持',boundary:'产量与工资可以长期脱节。历史分期、技术方向和劳动者能否分享收益分别需要对应的证据。',
    rows:[
      ['b02','c13','机器的使用','资本主义生产方式','机器的使用与相对剩余价值生产相关。'],
      ['b09','c13','恩格斯式停顿','工业革命时期的工资和产量','产量的增长可以长期领先于工资。','2'],
      ['b10','c17','生产率收益','劳动者的任务和权力','劳动边际生产力与协商权力共同影响工资。','1'],
    ]},
]

function Matrix({start}:{start?:string}) {
  const m=useReader()
  const cases=m.lib.study?.cases || []
  const [caseId,setCaseId]=useState(m.indexView.current?.caseId ?? start ?? '')
  const selected=cases.find(c=>c.id===caseId)
  const initial=m.lib.rounds[1].groups.findIndex(g=>g.title===m.doc.group)
  const [tab,setTab]=useState(m.indexView.current?.matrix ?? Math.max(0,initial))
  useEffect(()=>{
    if(m.indexView.current) Object.assign(m.indexView.current,{matrix:tab,caseId})
  },[tab,caseId,m.indexView])
  const active=themes[tab]
  return <div>
    {cases.length>0 && <div className="button-row comparison-tools">
      <div className="segments">
        <button aria-pressed={!selected} className={selected?'':'on'} onClick={()=>setCaseId('')}>同词辨析</button>
        <button aria-pressed={!!selected} className={selected?'on':''}
          onClick={()=>setCaseId(selected?.id || cases[0].id)}>案例对读</button>
      </div>
      {selected && <select aria-label="选择对读案例" value={caseId} onChange={e=>setCaseId(e.target.value)}>
        {cases.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
      </select>}
    </div>}
    {selected ? <CaseComparison item={selected}/> : <>
    <CompareSenses onCase={setCaseId}/>
    <div className="chiplist">{themes.map((t,n)=><button className={'chip '+(tab===n?'on':'')} key={n} onClick={()=>setTab(n)}>{t.title}</button>)}</div>
    <div className="wide-table">
      <table>
        <thead><tr><th>作者与著作</th><th>讨论对象</th><th>分析前提</th><th>机制与判断</th><th>适用范围</th><th>出处</th></tr></thead>
        <tbody>{active.rows.map(([book,id,subject,assumption,result,source])=>{
          const b=getBook(m.lib,book)!
          const claim=m.claims.find(c=>c.book===book && c.id===id)
          const anchor=claim?.anchors[Number(source || 0)]
          return <tr key={book}>
            <td><strong>{b.author}</strong><br/>{b.title}</td><td>{subject}</td><td>{assumption}</td><td>{result}</td>
            <td>{claim?.scope}</td>
            <td>{anchor?.locations[0] && <button className="text-action" onClick={()=>m.inspect({...anchor.locations[0],quote:anchor.quote})}>核对<ArrowUpRight size={14}/></button>}</td>
          </tr>
        })}</tbody>
      </table>
    </div>
    <p className="boundary"><strong>研究概括 · {active.verdict}</strong>　{active.boundary}</p>
    <div className="button-row">
      <button className="secondary" onClick={()=>m.go(active.mid)}>阅读本组跨书图</button>
      <button onClick={()=>m.go('analysis')}>跨书观点分析</button>
      <button onClick={()=>m.go('method')}>交叉验证操作卡</button>
      <button onClick={()=>m.split({doc:active.chap,i:0})}><Columns2 size={15}/>与当前正文对照</button>
    </div>
    <h3>核对命题与来源</h3>
    {active.rows.map(([b,id])=>{
      const claim=m.claims.find(c=>c.book===b && c.id===id)
      return claim ? <ClaimRow key={b} claim={claim}/> : null
    })}
    </>}
  </div>
}

function OpenQuestions() {
  const m=useReader()
  const [blocks,setBlocks]=useState<Block[]>([])
  useEffect(()=>{
    const d=m.lib.docs.ch13
    void blocksFor(d,0).then(rows=>setBlocks(rows.filter(b=>b.i>(d.toc.at(-1)?.i || 0)+1))).catch(fail)
  },[m.lib])
  return <>
    <div className="button-row"><button onClick={()=>m.go('ch13')}>查阅第十三章 <ChevronRight size={16}/></button>
      <button onClick={()=>m.open('notes','question')}>我的疑问 <ChevronRight size={16}/></button></div>
    {blocks.map(b=><div key={b.i} className="source-item"><p>{b.text}</p>
      <div className="button-row"><button onClick={()=>m.ask('请梳理双方已有的依据和仍缺少的证据。',b.text,'ch13')}>请教导师</button>
        <button onClick={()=>m.go({doc:'ch13',i:b.i})}>回到正文 <ArrowUpRight size={14}/></button></div></div>)}
  </>
}

function ClaimIndex() {
  const m=useReader()
  const [saved]=useState(m.claimView)
  const [book,setBook]=useState(saved?.book || '')
  const [term,setTerm]=useState(saved?.term || '')
  const list=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const body=list.current?.closest('.modal-body')
    if (!body || !saved) return
    const open=new Set(saved.expanded)
    list.current?.querySelectorAll<HTMLDetailsElement>('.claim').forEach(el=>{
      el.open=open.has(el.dataset.claim || '')
    })
    body.scrollTop=saved.scrollTop
  },[saved])
  function inspect(place:Place){
    const expanded=Array.from(list.current?.querySelectorAll<HTMLElement>('.claim[open]') || [],
      el=>el.dataset.claim!)
    m.inspect(place,true,{book,term,expanded,scrollTop:list.current?.closest('.modal-body')?.scrollTop || 0})
  }
  const query=term.trim().toLowerCase()
  const claims=m.claims.filter(c=>(!book || c.book===book) && (!query ||
    [c.topic,c.proposition,c.argument,c.scope,c.counter,...c.premises,...c.anchors.map(a=>a.quote)]
      .join(' ').toLowerCase().includes(query)))
  return <>
    <div className="filters">
      <input type="search" aria-label="命题检索" placeholder="查找命题、论证或原文引句" value={term} onChange={e=>setTerm(e.target.value)}/>
      <select aria-label="命题来源" value={book} onChange={e=>setBook(e.target.value)}>
        <option value="">全部著作</option>
        {m.lib.books.filter(b=>!b.ref).map(b=><option key={b.id} value={b.id}>{b.title}</option>)}
      </select>
    </div>
    <p className="small muted">{claims.length} 条命题 · {claims.reduce((n,c)=>n+c.anchors.length,0)} 处引文</p>
    <div ref={list}>{claims.map(c=><ClaimRow key={c.book+c.id} claim={c} onSource={inspect}/>)}</div>
  </>
}

export function Knowledge() {
  const m=useReader()
  const [type,param]=m.tab.split(':')
  const [saved]=useState(()=>m.indexView.current)
  const [tab,setTab]=useState(!type || type==='mastery' || type==='terms'?'concepts':type)
  const [term,setTerm]=useState(saved?.term || '')
  const [level,setLevel]=useState(saved?.level ?? (type==='mastery'||type==='terms'?param || '':''))
  const [section,setSection]=useState(saved?.section ?? (type==='terms'?'term':type==='mastery'?'concept':''))
  const [source,setSource]=useState(saved?.source || '')
  const [theme,setTheme]=useState(saved?.theme || '')
  useLayoutEffect(()=>{
    m.indexView.current={...m.indexView.current,tab,term,level,section,source,theme,scroll:0}
  },[m.indexView,tab,term,level,section,source,theme])
  useLayoutEffect(()=>{
    const body=document.querySelector('.dialog-knowledge .modal-body')
    if(body && saved) body.scrollTop=saved.scroll
  },[saved])
  const conceptIds=idsOf(m.lib.rounds[1])
  const query=term.trim().toLowerCase()
  const entries=useMemo(()=>[...conceptIds.map(id=>m.lib.docs[id]),...Object.values(m.lib.docs).filter(d=>d.kind==='term')],[m.lib])
  const rank=(d:typeof m.doc)=>!query?0:d.title.toLowerCase()===query || d.aliases?.some(s=>s.toLowerCase()===query)?(d.kind==='term'?0:1):d.title.includes(query)?2:3
  const list=entries.filter(d=>(!section || d.kind===section || section==='senses' && d.senses?.length)
    && (!source || d.books?.includes(source))
    && [d.title,d.author,d.definition,...(d.aliases||[]),...(d.keywords||[])].join(' ').toLowerCase().includes(query)
    && (level==='unmastered'?m.progress[d.id]?.mastery!=='已经掌握':!level || level===(m.progress[d.id]?.mastery || '未评价'))
    && (!theme || d.group===theme)).sort((a,b)=>rank(a)-rank(b))
  return <div className="knowledge">
    <div className="tabs">
      <button className={tab==='concepts'?'on':''} onClick={()=>setTab('concepts')}><BookOpen size={16}/>概念索引</button>
      <button className={tab==='claims'?'on':''} onClick={()=>setTab('claims')}><LibraryBig size={16}/>核心命题</button>
      <button className={tab==='matrix'?'on':''} onClick={()=>setTab('matrix')}><Columns2 size={16}/>跨书对照</button>
      <button className={tab==='graph'?'on':''} onClick={()=>setTab('graph')}><Network size={16}/>关系图</button>
      <button className={tab==='questions'?'on':''} onClick={()=>setTab('questions')}><FileQuestion size={16}/>未决问题</button>
    </div>
    {tab==='matrix' && <Matrix start={type==='matrix'?param:undefined}/>}
    {tab==='claims' && <ClaimIndex/>}
    {tab==='graph' && <Suspense fallback={<div className="empty">正在整理关系…</div>}><Graph start={type==='graph'?param:''}/></Suspense>}
    {tab==='questions' && <OpenQuestions/>}
    {tab==='concepts' && <>
      <div className="filters">
        <input type="search" aria-label="检索概念" placeholder="搜索术语、别名或释义" value={term} onChange={e=>setTerm(e.target.value)}/>
        <select aria-label="概念来源" value={source} onChange={e=>setSource(e.target.value)}>
          <option value="">所有著作</option>
          {m.lib.books.filter(b=>!b.ref).map(b=><option key={b.id} value={b.id}>{b.title}</option>)}
        </select>
        <select aria-label="选择主题" value={theme} onChange={e=>setTheme(e.target.value)}>
          <option value="">全部主题</option>
          {m.lib.rounds[1].groups.map(g=><option key={g.title}>{g.title}</option>)}
        </select>
        <select aria-label="掌握程度" value={level} onChange={e=>setLevel(e.target.value)}>
          <option value="">掌握程度</option>
          <option value="unmastered">尚未掌握</option>
          {['未评价','尚有疑问','基本理解','已经掌握'].map(t=><option key={t}>{t}</option>)}
        </select>
      </div>
      <div className="button-row">
        <div className="segments">{[['','全部'],['term','独立概念'],['concept','主题卡'],['senses','同词辨析']].map(([id,label])=>
          <button key={id} className={section===id?'on':''} onClick={()=>setSection(id)}>{label}</button>)}</div>
        <span className="muted small">{list.length} 项</span>
      </div>
      {!!m.lib.lexiconProblems?.length && <details className="contents"><summary>{m.lib.lexiconProblems.length} 项词库资料待核实</summary>
        {m.lib.lexiconProblems.map((e,i)=><p key={i}>{e}</p>)}</details>}
      {list.map(d=><div className="concept-row" data-entry={d.id} key={d.id}>
        <StepIcon progress={m.progress[d.id]}/>
        <button onClick={()=>m.inspect({doc:d.id,i:0})}>
          <strong>{d.title}　<span>{d.kind==='term'?d.author+' · '+getBook(m.lib,d.book)?.title:'主题卡 · '+d.group}</span></strong>
          <span>{d.definition}</span>
          {!!d.terms?.length && <span>独立概念已掌握 {d.terms.filter(id=>m.progress[id]?.mastery==='已经掌握').length} / {d.terms.length}</span>}
        </button>
        <button title="在主栏阅读" aria-label={'阅读 '+d.title} onClick={()=>m.go(d.id)}><ArrowUpRight size={16}/></button>
      </div>)}
      {!list.length && <div className="empty">未找到匹配概念</div>}
    </>}
  </div>
}

function Highlight({text,query}:{text:string;query:string}) {
  const i=text.toLowerCase().indexOf(query.toLowerCase())
  if(i<0 || !query) return <>{text}</>
  const start=Math.max(0,i-65)
  return <>{start?'…':''}{text.slice(start,i)}<mark>{text.slice(i,i+query.length)}</mark>{text.slice(i+query.length,i+query.length+110)}{i+query.length+110<text.length?'…':''}</>
}

export function SearchPage() {
  const m=useReader()
  const saved=m.searchResult
  const [term,setTerm]=useState(saved?.term ?? m.term)
  const [scope,setScope]=useState(saved?.scope ?? m.scope)
  const [hybrid,setHybrid]=useState(saved?.hybrid ?? (m.scope==='all'))
  const [mode,setMode]=useState(saved?.mode || '')
  const [hits,setHits]=useState<Hit[]>(saved?.hits || [])
  const [pending,setPending]=useState(false)
  const [last,setLast]=useState(saved?.term || '')
  const [error,setError]=useState('')
  const abort=useRef<AbortController|undefined>(undefined)
  const input=useRef<HTMLInputElement>(null)
  const restoring=useRef(!!saved)
  const isLocal=scope.startsWith('doc:') || scope.startsWith('book:') || scope==='concepts' || scope==='notes'
  const run=async(value=term,store=true)=>{
    abort.current?.abort()
    const query=value.trim()
    if(!query){setHits([]);setLast('');setPending(false);return}
    const controller=new AbortController()
    abort.current=controller
    setPending(true)
    setError('')
    setLast(query)
    setHits([])
    if(store && scope!=='notes') m.configure({recent:[query,...m.prefs.recent.filter(t=>t!==query)].slice(0,12)})
    try {
      if(scope==='notes') {
        const results = m.notes.filter(n=>!n.deleted && m.lib.docs[n.doc] && [n.text,n.title,n.quote,n.tags?.join(' ')].join(' ').toLowerCase().includes(query.toLowerCase()))
        setHits(results.map(n=>({doc:n.doc, i:n.loc?.i || 0, ...n.loc, noteId:n.id, title:n.title || titleOf(m.lib.docs[n.doc]),kind:'note',text:[n.text,n.quote,n.tags?.join(' ')].filter(Boolean).join(' · ')})))
        setMode('exact')
      } else {
        const data=await send<{hits:Hit[],mode:string}>('/api/search',{query,scope,hybrid:hybrid && !isLocal,limit:isLocal?180:24},'POST',{signal:controller.signal})
        if(!controller.signal.aborted) {setHits(data.hits);setMode(data.mode)}
      }
    }catch(e) {if(!controller.signal.aborted) setError((e as Error).message)}
    finally {if(!controller.signal.aborted)setPending(false)}
  }
  useLayoutEffect(()=>{
    const container=input.current?.closest('.modal-body')
    if (container && saved) container.scrollTop=saved.scrollTop
  },[])
  useEffect(()=>{
    input.current?.focus({preventScroll:true})
    if(!restoring.current && term.trim()) void run(term,false)
    restoring.current=false
    return ()=>abort.current?.abort()
  },[scope,hybrid])
  useEffect(()=>{
    if(hybrid && !isLocal && term.trim()) return
    const timer=setTimeout(()=>{if(last!==term.trim()) void run(term,false)},75)
    return ()=>clearTimeout(timer)
  },[term,hybrid,isLocal,last])
  const follow=(h:Hit,main=false)=>{
    const scrollTop=input.current?.closest('.modal-body')?.scrollTop || 0
    m.setSearchResult({term:last,scope,hybrid,mode,hits,scrollTop,opened:h.doc})
    const note=h.noteId && m.notes.find(n=>n.id===h.noteId && !n.deleted)
    const place={doc:h.doc,i:h.i,quote:h.quote,offset:h.offset,nth:h.nth,page:h.page,chapter:h.chapter,unit:h.unit}
    if(main) m.go(place)
    else if(note) m.edit(note)
    else m.inspect(place,true,'search')
  }
  const grouped=useMemo(()=>{
    const groups=new Map<string,Hit[]>()
    for(const h of hits) {
      const key=scope==='notes'?'个人笔记':h.kind==='term' && !h.i?'独立概念':kinds[h.kind]
      if(!groups.has(key)) groups.set(key,[])
      groups.get(key)!.push(h)
    }
    const order=['独立概念','主题卡','综合读本','原著']
    const rank=(key:string)=>order.includes(key)?order.indexOf(key):order.length
    return Array.from(groups.entries()).sort(([a],[b])=>rank(a)-rank(b))
  },[scope,hits])
  const matches=hits.filter(h=>h.kind==='term' && !h.i && h.exactTerm).map(h=>m.lib.docs[h.doc]).filter(Boolean)
  const matchedIds=new Set(matches.map(d=>d.id))
  const topics=Array.from(new Set(matches.flatMap(d=>d.topics||[])))
  const contrast=/区别|对照|辨析|易混|区分/
  const related=new Set(matches.flatMap(d=>[...(d.senses||[]),...(d.links||[]).filter(l=>contrast.test(l.type)).map(l=>l.to)]))
  if(matches.length){
    for(const d of Object.values(m.lib.docs)){
      if(d.links?.some(l=>matchedIds.has(l.to) && contrast.test(l.type))) related.add(d.id)
    }
    for(const id of matchedIds) related.delete(id)
  }
  const claims=m.claims.filter(c=>c.terms?.some(id=>matchedIds.has(id)))
  const personal=last && scope==='all' && m.notes.filter(n=>!n.deleted && (matchedIds.has(n.doc) || [n.text,n.quote,n.title].join(' ').includes(last)))
  return <div className="search-page">
    <form className="filters" onSubmit={e=>{e.preventDefault();void run()}}>
      <input type="search" aria-label="搜索词" autoFocus ref={input} value={term} onChange={e=>setTerm(e.target.value)}
        placeholder={isLocal?'输入原文或关键词':'输入关键词，或直接提一个问题'} maxLength={1500}/>
      <select aria-label="搜索范围" value={scope} onChange={e=>setScope(e.target.value)}>
        <option value="all">全部资料</option><option value={'doc:'+m.active}>当前篇章</option>
        {scope.startsWith('doc:') && scope!=='doc:'+m.active && <option value={scope}>查阅中的资料</option>}
        <option value="readers">综合读本</option><option value="concepts">概念与别名</option>
        <option value="books">全部主读原著</option>
        <option value="notes">个人笔记</option>
        <optgroup label="指定原著">{m.lib.books.map(b=><option key={b.id} value={'book:'+b.id}>{b.title}</option>)}</optgroup>
      </select>
      <button type="submit" className="primary"><Search size={16}/>搜索</button>
    </form>
    <div className="button-row">
      {!isLocal && <div className="segments"><button className={hybrid?'on':''} onClick={()=>setHybrid(true)}>混合检索</button>
        <button className={!hybrid?'on':''} onClick={()=>setHybrid(false)}>精确查找</button></div>}
      <span className="muted small">{!pending && last?(mode==='fallback'?'已回退到精确查找 · ':'')+hits.length+' 条结果':''}</span>
    </div>
    {pending && <div className="empty"><span className="spinner"/>正在检索本地书库…<button onClick={()=>{abort.current?.abort();setPending(false);setLast('')}}>取消</button></div>}
    {error && <p className="empty">{error}</p>}
    {!last && !pending && <>
      {!!m.prefs.recent.length && <><h3><History size={16}/>最近搜索 <button onClick={()=>m.configure({recent:[]})}>清空</button></h3>
        <div className="chiplist">{m.prefs.recent.map(t=><button className="chip" key={t} onClick={()=>{setTerm(t);void run(t)}}>{t}</button>)}</div></>}
      <h3>从当前内容出发</h3>
      <div className="chiplist">{(m.doc.concepts?.length?m.doc.concepts:m.lib.rounds[1].groups.map(g=>g.ids[0])).map(id=>
        <button key={id} className="chip" onClick={()=>{const t=m.lib.docs[id].title;setTerm(t);void run(t)}}>{m.lib.docs[id].title}</button>)}</div>
    </>}
    {!!last && !pending && !error && !hits.length && !(personal && personal.length) && <div className="empty">没有找到相关资料，请尝试更短的关键词。</div>}
    {!pending && grouped.map(([kind,items])=><div key={kind}>
      <h3>{kind} · {items.length}</h3>
      {items.map((h,n)=><div key={n} className="hit" data-source={h.doc} data-start={h.i}>
        <button onClick={()=>follow(h)}>
          <strong>{h.title}</strong> <span className="small muted">{h.unit}
            {h.kind==='term' && !h.i && ' · '+getBook(m.lib,m.lib.docs[h.doc]?.book)?.title}</span>
          <p><Highlight text={h.text} query={h.text.toLowerCase().includes(last.toLowerCase())?last:h.quote || last}/></p>
        </button>
        <button title="在主栏打开" aria-label="在主栏打开" onClick={()=>follow(h,true)}><ArrowUpRight size={17}/></button>
      </div>)}
      {kind==='独立概念' && matches.length>0 && <div className="search-connections">
        {!!topics.length && <div className="chiplist"><span className="mini-label">所属主题</span>{topics.map(id=>
          <button key={id} className="chip" onClick={()=>follow({doc:id,i:0,title:m.lib.docs[id].title,text:'',kind:'concept'})}>{titleOf(m.lib.docs[id])}</button>)}</div>}
        {!!related.size && <div className="chiplist"><span className="mini-label">对照与辨析</span>{[...related].map(id=>
          <button key={id} className="chip" onClick={()=>follow({doc:id,i:0,title:m.lib.docs[id].title,text:'',kind:'term'})}>{titleOf(m.lib.docs[id])}</button>)}</div>}
        {!!claims?.length && <><h3>理论命题</h3>{claims.map(c=><ClaimRow key={c.book+c.id} claim={c} onSource={p=>follow({...p,kind:'book',text:'',title:''})}/>)}</>}
      </div>}
    </div>)}
    {!pending && personal && personal.length>0 && <details className="contents">
      <summary>个人笔记 · {personal.length} 条，仅在本机查找</summary>
      {personal.map(n=><p key={n.id}><button onClick={()=>m.edit(n)}>{n.private?'私密 · ':''}{n.title || n.text.slice(0,60) || n.quote.slice(0,60)}</button></p>)}
    </details>}
  </div>
}
