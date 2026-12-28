import { useEffect, useRef, useState } from 'react'
import cytoscape, { type Core, type ElementDefinition } from 'cytoscape'
import { Focus, Minus, Plus } from 'lucide-react'
import { idsOf, titleOf } from './model'
import { useReader } from './state'

export default function Graph({start}:{start:string}) {
  const m=useReader()
  const concepts=idsOf(m.lib.rounds[1])
  const entries=Object.values(m.lib.docs).filter(doc=>doc.kind==='term')
  const saved=m.indexView.current?.graph
  const [center,setCenter]=useState(saved?.center || start || (['concept','term'].includes(m.doc.kind)?m.active:m.doc.concepts?.[0]) || concepts[0])
  const [depth,setDepth]=useState(saved?.depth || '1')
  const [filter,setFilter]=useState(saved?.filter || '')
  const [topic,setTopic]=useState(saved?.topic || '')
  const [books,setBooks]=useState(saved?.books ?? true)
  const node=useRef<HTMLDivElement>(null)
  const cy=useRef<Core|null>(null)
  const d=m.lib.docs[center]
  const local=d.kind==='term'
  const nearby=local && depth==='1'
  const [edge,setEdge]=useState<{from:string;to:string;label:string}>()
  const focusOn=(id:string)=>{
    setCenter(id)
    setEdge(undefined)
    setTopic('')
    setDepth('1')
  }
  useEffect(()=>{
    if(!node.current) return
    if(m.indexView.current) m.indexView.current.graph={center,depth,filter,topic,books}
    const ids=new Set<string>([center])
    const all=idsOf(m.lib.rounds[1])
    if(depth==='theme'){
      const themes=local?d.topics || []:[d.id]
      themes.forEach(id=>{
        ids.add(id)
        m.lib.docs[id].terms?.forEach(child=>ids.add(child))
      })
    }
    else if(depth==='all') {
      ids.clear()
      all.forEach(id=>ids.add(id))
    }
    else for(let n=0;n<Number(depth);n++){
      for(const id of [...ids]){
        const doc=m.lib.docs[id]
        if(local){
          doc.links?.forEach(l=>ids.add(l.to))
          doc.senses?.forEach(other=>ids.add(other))
          entries.filter(t=>t.links?.some(l=>l.to===id)).forEach(t=>ids.add(t.id))
          continue
        }
        for(const rel of [...(doc.related||[]),...(doc.conflicts||[])]) ids.add(rel)
        all.filter(a=>m.lib.docs[a].related?.includes(id) || m.lib.docs[a].conflicts?.includes(id)).forEach(a=>ids.add(a))
      }
    }
    const elements:ElementDefinition[]=[]
    const edges=new Set<string>()
    const titles=new Set<string>()
    for(const id of ids) {
      const doc=m.lib.docs[id]
      if(!doc || (id!==center && ((topic && doc.group!==topic) || (filter && (m.progress[id]?.mastery || '未评价')!==filter)))) {
        ids.delete(id)
        continue
      }
      const label=nearby && books ? doc.title+'\n'+doc.author : titleOf(doc)
      elements.push({data:{id,label},classes:id===center?'center':doc.kind==='term'?'entry':'concept'})
    }
    for(const id of ids) {
      const doc=m.lib.docs[id]
      if(doc.kind==='term'){
        const connect=(to:string,label:string,directed=true)=>{
          if(!ids.has(to)) return
          const key=directed?id+'>'+to+':'+label:[id,to].sort().join('|')
          if(edges.has(key)) return
          edges.add(key)
          elements.push({data:{source:id,target:to,label},classes:'meaning '+(directed?'directed':'conflict')})
        }
        doc.links?.forEach(l=>connect(l.to,l.type,!/对照|辨析|区别|易混|区分/.test(l.type)))
        doc.senses?.forEach(other=>connect(other,'同词辨析',false))
        if(depth==='theme') doc.topics?.forEach(t=>connect(t,'所属主题'))
      }
      const add=(to:string,kind:string,reverse=false)=>{
        const key=[id,to].sort().join('|')
        if(edges.has(key) || id===to) return
        edges.add(key)
        elements.push({data:{source:reverse?to:id,target:reverse?id:to},classes:kind})
      }
      for(const other of [...(doc.conflicts||[]),...(doc.related||[])]){
        if(!ids.has(other)) continue
        const peer=m.lib.docs[other]
        const conflict=doc.conflicts?.includes(other) || peer.conflicts?.includes(id)
        const up=doc.upstream?.includes(other) || peer.downstream?.includes(id)
        const down=doc.downstream?.includes(other) || peer.upstream?.includes(id)
        const direction=up && down?' bidirectional':up || down?' directed':''
        add(other,(conflict?'conflict':'connection')+direction,!!up && !down)
      }
      if(books && !nearby) for(const bk of m.lib.books.filter(b=>doc.books?.includes(b.id))){
        if(!titles.has(bk.id)){
          titles.add(bk.id)
          elements.push({data:{id:bk.id,label:'《'+bk.title+'》'},classes:'book'})
        }
        add(bk.id,'source')
      }
    }
    const style=getComputedStyle(node.current)
    const color=(s:string)=>style.getPropertyValue(s).trim()
    const peers=[...ids].filter(id=>id!==center)
    const positions:Record<string,{x:number;y:number}>={[center]:{x:0,y:0}}
    if(nearby) peers.forEach((id,i)=>{
      const count=Math.ceil((peers.length-i%2)/2)
      positions[id]={x:i%2?310:-310,y:(Math.floor(i/2)-(count-1)/2)*122}
    })
    const graph=cytoscape({
      container:node.current, elements,
      layout:nearby?{name:'preset',positions,fit:true,padding:26}
        :{name:'cose',animate:false,randomize:false,fit:true,padding:24,nodeRepulsion:()=>250000,
        idealEdgeLength:()=>135,numIter:600,gravity:0.32},
      style:[
        {selector:'node',style:{label:'data(label)','font-family':'Noto Sans SC, Microsoft YaHei, sans-serif',
          shape:'round-rectangle','text-valign':'center','text-halign':'center','text-wrap':'wrap',
          'text-max-width':'130px',width:144,height:53,color:color('--ink'),'background-color':color('--tint'),
          'font-size':16,'border-color':color('--line'),'border-width':1}},
        {selector:'.center',style:{'background-color':color('--accent'),color:color('--paper'),'font-weight':'bold',
          'text-max-width':'150px',width:167,height:62}},
        {selector:'.book',style:{'background-color':color('--paper'),'border-color':color('--muted'),'font-size':14}},
        {selector:'edge',style:{'line-color':color('--muted'),width:1.4,opacity:0.6}},
        {selector:'.directed, .bidirectional',style:{'curve-style':'bezier','target-arrow-shape':'triangle',
          'target-arrow-color':color('--accent'),'arrow-scale':1.25,'line-color':color('--accent'),opacity:0.83}},
        {selector:'.bidirectional',style:{'source-arrow-shape':'triangle','source-arrow-color':color('--accent')}},
        {selector:'.conflict',style:{'line-color':color('--conflict'),'line-style':'dashed',width:2.5,opacity:1}},
        {selector:'.source',style:{'line-style':'dotted'}},
        {selector:'.meaning',style:{label:'data(label)','font-size':14,'text-rotation':'none','text-events':'yes',
          'text-background-opacity':1,'text-background-color':color('--paper'),'text-background-padding':'4px',
          'text-wrap':'wrap','text-max-width':'105px',color:color('--ink'),'curve-style':'bezier',opacity:1}},
      ],
    })
    cy.current=graph
    graph.on('tap','edge.meaning',e=>setEdge({from:e.target.source().id(),to:e.target.target().id(),label:e.target.data('label')}))
    graph.on('tap','node',e=>{
      const id=e.target.id()
      if(id.startsWith('b')) m.open('library',id)
      else m.inspect({doc:id,i:0})
    })
    return ()=>{graph.destroy();cy.current=null}
  },[m.lib,center,depth,topic,filter,books])
  function zoom(factor:number){
    const g=cy.current
    if(g) g.zoom({level:g.zoom()*factor,renderedPosition:{x:g.width()/2,y:g.height()/2}})
  }
  return <>
    <div className="filters">
      <select value={center} aria-label="中心概念" onChange={e=>focusOn(e.target.value)}>
        <optgroup label="主题卡">
        {concepts.map(id=><option key={id} value={id}>{m.lib.docs[id].title}</option>)}
        </optgroup>
        <optgroup label="独立概念">{entries.map(t=><option key={t.id} value={t.id}>{t.title} · {t.author}</option>)}</optgroup>
      </select>
      <select value={depth} aria-label="关系深度" onChange={e=>{
        setEdge(undefined)
        if(local && e.target.value==='all') setCenter(d.topics![0])
        setDepth(e.target.value)
      }}>
        <option value="1">一层关系</option><option value="2">两层关系</option>
        {(local || !!d.terms?.length) && <option value="theme">主题内概念</option>}<option value="all">全局图</option>
      </select>
      <select aria-label="图谱主题" value={topic} onChange={e=>setTopic(e.target.value)}>
        <option value="">所有主题</option>{m.lib.rounds[1].groups.map(g=><option key={g.title}>{g.title}</option>)}
      </select>
      <select aria-label="图谱掌握程度" value={filter} onChange={e=>setFilter(e.target.value)}>
        <option value="">掌握程度</option>{['尚有疑问','基本理解','已经掌握','未评价'].map(t=><option key={t}>{t}</option>)}
      </select>
      <label className="inline-check"><input type="checkbox" checked={books} onChange={e=>setBooks(e.target.checked)}/>{nearby?'作者':'著作'}</label>
    </div>
    <div className="graph" ref={node}/>
    <div className="button-row">
      <span className="muted small">{local||depth==='theme'?'沿箭头读关系，虚线表示对照。点关系查看两端依据。':'箭头从上游指向下游，实线表示关联，虚线表示分歧，点线连接著作'}</span>
      <span className="spacer"/>
      <button onClick={()=>zoom(1.3)} aria-label="放大"><Plus size={16}/></button>
      <button onClick={()=>zoom(1/1.3)} aria-label="缩小"><Minus size={16}/></button>
      <button onClick={()=>cy.current?.fit(undefined,24)} aria-label="适应窗口"><Focus size={16}/></button>
    </div>
    <p className="graph-detail"><button className="text-action" onClick={()=>m.inspect({doc:d.id,i:0})}>{titleOf(d)} ↗</button>　{d.definition}</p>
    {local && <div className="chiplist">
      {entries.flatMap(t=>t.links?.filter(l=>t.id===center || l.to===center).map(l=>
        <button key={t.id+l.type+l.to} className="chip" onClick={()=>setEdge({from:t.id,to:l.to,label:l.type})}>
          {titleOf(t)} · {l.type} · {titleOf(m.lib.docs[l.to])}
        </button>)||[])}
    </div>}
    {edge && <section className="graph-evidence">
      <strong>{titleOf(m.lib.docs[edge.from])}　{edge.label}　{titleOf(m.lib.docs[edge.to])}</strong>
      <p className="small muted">关系来自知识库整理。可分别核对原著。</p>
      {[edge.from,edge.to].map(id=>{
        const entry=m.lib.docs[id],place=entry.citations?.[0]
        return <div className="button-row" key={id}>
          <button className="chip" onClick={()=>focusOn(id)}>{titleOf(entry)} · 设为中心</button>
          <button className="text-action" onClick={()=>m.inspect(place||{doc:id,i:0})}>{place?'核对原文 · '+(place.unit || entry.author):'展开主题'} ↗</button>
        </div>
      })}
    </section>}
    {depth==='theme' && <div className="chiplist">{(local?d.topics||[]:[d.id]).flatMap(id=>m.lib.docs[id].terms||[]).map(id=>
      <button className="chip" key={id} onClick={()=>focusOn(id)}>{titleOf(m.lib.docs[id])}</button>)}</div>}
  </>
}
