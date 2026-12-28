import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, BookMarked, ChevronRight, Columns2, Copy, Download, LockKeyhole, Plus, RotateCcw, SquarePen, Trash2 } from 'lucide-react'
import { dateLabel, newNote, noteKinds, relocate, titleOf, type Note, type Place } from './model'
import { exportNotes, RequestError, savePicker } from './api'
import { useReader, fail, notice } from './state'
import { KeepDraft, Markdown } from './Article'
import { onFlush, saveAll, waitForNote } from './writes'

export function NoteList({items}:{items:Note[]}) {
  const m=useReader()
  if(!items.length) return <div className="empty"><BookMarked size={27}/><p>这里还没有笔记</p>选中一段正文，就能划线、写批注或记录疑问。</div>
  return <div className="note-list">{items.map(n=>{
    const d=m.lib.docs[n.doc]
    const loc=n.loc?.doc ? n.loc : {doc:n.doc,i:0}
    return <article key={n.id}>
      <div className="button-row">
        <span className="mini-label">{noteKinds[n.kind] || '笔记'}{n.private && <LockKeyhole size={12}/>}</span>
        {n.saveState==='pending' && <span className="small muted">保存中…</span>}
        {n.saveState==='failed' && <button className="text-action" onClick={()=>void m.saveNote(n).catch(fail)}>尚未保存 · 重试</button>}
        {n.saveState==='conflict' && <KeepDraft note={n}/>}
        <span className="muted small">{dateLabel(n.updated)}</span><span className="spacer"/>
        {n.deleted ? <button onClick={()=>void m.saveNote({...n,deleted:false}).then(()=>notice('已恢复')).catch(fail)}>
          <RotateCcw size={14}/>恢复</button> :
          <>
            {!(m.panel==='compare' && m.prefs.compareNote===n.id) && <button title="与正文对照" aria-label="与正文对照" onClick={()=>m.split(undefined,'',n.id)}><Columns2 size={15}/></button>}
            <button title="编辑" aria-label="编辑笔记" onClick={()=>m.edit(n)}><SquarePen size={15}/></button>
            <button title="移到回收站" aria-label="移到回收站" onClick={()=>void m.saveNote({...n,deleted:true}).then(()=>notice('已移到回收站')).catch(fail)}><Trash2 size={15}/></button>
          </>}
      </div>
      {n.title && <h3>{n.title}</h3>}
      {n.quote && <blockquote>{n.quote}</blockquote>}
      {n.text && <Markdown text={n.text}/>}
      {!!n.tags?.length && <div className="tags">{n.tags.map(t=><span key={t}>#{t}</span>)}</div>}
      {d && <button className="text-action source-link" onClick={()=>m.go(loc)}><ArrowUpRight size={14}/>{titleOf(d)}{loc.unit && ' · '+loc.unit}</button>}
    </article>
  })}</div>
}

export function Notes() {
  const m=useReader()
  const [filter,setFilter]=useState(m.tab || 'all')
  const [term,setTerm]=useState('')
  const [book,setBook]=useState('')
  const [stale,setStale]=useState('')
  const [refreshing,setRefreshing]=useState(false)
  const docs=[...new Set(m.notes.map(n=>n.doc))].filter(x=>m.lib.docs[x])
  const items=m.notes.filter(n=>{
    if((filter==='deleted')!==!!n.deleted || (book && n.doc!==book)) return false
    if(filter==='loose' && m.lib.docs[n.doc] && (!n.loc?.version || m.lib.docs[n.doc]?.version===n.loc?.version)) return false
    if(!['all','loose','deleted'].includes(filter) && filter!==n.kind) return false
    return [n.text,n.quote,n.title,n.tags?.join(' '),titleOf(m.lib.docs[n.doc])].join(' ').toLowerCase().includes(term.toLowerCase())
  }).sort((a,b)=>(b.updated || 0)-(a.updated || 0))
  const canExport=!stale && !refreshing && !items.some(n=>n.saveState)
  const saveMarkdown=(chooseFile=false)=>void exportNotes(items,saveAll,chooseFile).catch(error=>{
    if(error instanceof RequestError && error.status===409) setStale(error.message)
    else fail(error)
  })
  const refresh=()=>{
    setRefreshing(true)
    void m.reloadNotes().then(()=>setStale('')).catch(fail).finally(()=>setRefreshing(false))
  }
  return <>
    <div className="filters">
      <input type="search" placeholder="搜索笔记、摘录、标签" value={term} onChange={e=>setTerm(e.target.value)}/>
      <select value={filter} aria-label="标记类型" onChange={e=>setFilter(e.target.value)}>
        <option value="all">全部标记</option>
        {Object.entries(noteKinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        <option value="loose">待重新定位</option><option value="deleted">回收站</option>
      </select>
      <select aria-label="笔记来源" value={book} onChange={e=>setBook(e.target.value)}>
        <option value="">所有来源</option>
        {docs.map(id=><option key={id} value={id}>{titleOf(m.lib.docs[id])}</option>)}
      </select>
    </div>
    <div className="button-row">
      <span className="muted small">共 {items.length} 条</span><span className="spacer"/>
      <button disabled={refreshing} onClick={refresh}>刷新列表</button>
      {filter!=='deleted' && items.length>0 && <>
        <button disabled={!canExport} title="仅导出当前筛选结果" onClick={()=>saveMarkdown()}><Download size={15}/>导出 Markdown</button>
        {savePicker && <button disabled={!canExport} onClick={()=>saveMarkdown(true)}>另存为…</button>}
      </>}
      <button className="primary" onClick={()=>m.edit({...newNote(m.active,'note'),loc:m.cursor.current})}><Plus size={16}/>写笔记</button>
    </div>
    {stale ? <p className="backup-confirm" role="alert">{stale}</p> :
      filter!=='deleted' && items.length>0 && <p className="muted small">仅导出当前筛选结果{items.some(n=>n.private)?'，其中包含私密笔记':''}。</p>}
    {filter==='loose' && Object.entries(m.progress).map(([id,p])=>p.unresolved && m.lib.docs[id] ?
      <div className="source-item" key={id}>
        <strong>待重新定位的阅读进度 · {titleOf(m.lib.docs[id])}</strong>
        <p>{p.unresolved.sample || p.unresolved.quote}</p>
        <div className="button-row">
          <button onClick={()=>m.go(p.unresolved!)}>查看原位置附近</button>
          {m.active===id && <button onClick={()=>m.updateProgress(id,{pos:m.cursor.current,unresolved:null})}>采用当前阅读位置</button>}
        </div>
      </div> : null)}
    <NoteList items={items}/>
  </>
}

export function Editor() {
  const m=useReader()
  const original=m.draft!
  const live=m.notes.find(item=>item.id===original.id)
  const [note,setNote]=useState(original)
  const [tags,setTags]=useState(original.tags?.join('，') || '')
  const [preview,setPreview]=useState(false)
  const [state,setState]=useState(original.updated && !original.saveState?'已保存':'')
  const [locations,setLocations]=useState<Place[]>([])
  const dirty=useRef<Note|null>(null)
  const persist=useRef(m.saveNote)
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    if (dirty.current || !live) return
    setState(live.saveState==='pending'?'保存中…':live.saveState?'尚未保存':'已保存')
  },[live])
  function update(change:Partial<Note>) {
    const data={...note,...change}
    setNote(data)
    setState('保存中…')
    dirty.current=data
  }
  const save=async (finish=false) => {
    const data=dirty.current
    if(!data) {
      if (finish) {
        if (live?.saveState==='failed' || (!live && !note.updated)) await persist.current(note)
        else await waitForNote(note.id)
      }
      return
    }
    if(!data.quote && !data.text.trim() && !data.title.trim() && !data.updated) return
    let saved:Note
    try {
      saved=await persist.current(data)
    } catch (error) {
      if (dirty.current===data) {
        setState('尚未保存')
        if(error instanceof RequestError && error.status===409) dirty.current=null
      }
      throw error
    }
    if(dirty.current===data) {
      dirty.current=null
      setState('已保存')
      setNote(saved)
    }
  }
  useEffect(()=>{
    const timer=window.setInterval(()=>void save().catch(fail),900)
    const onLeave=()=>{void save().catch(fail)}
    const detach=onFlush(onLeave)
    window.addEventListener('pagehide',onLeave)
    return ()=>{
      clearInterval(timer)
      detach()
      window.removeEventListener('pagehide',onLeave)
      onLeave()
    }
  },[])
  async function finish(){
    setBusy(true)
    try {
      await save(true)
      m.setPopup(null)
      notice('笔记已保存')
    } catch(e){ fail(e) }
    finally{ setBusy(false) }
  }
  const d=m.lib.docs[note.doc]
  const locate=async(candidate?:number)=>{
    const loc=note.loc
    if(!loc) return
    const result = await relocate(loc,note.parts,candidate)
    if(result.exact) {
      update({loc:result.loc,parts:result.parts})
      notice('已重新匹配原文位置')
    } else if(result.alternatives?.length) {
      setLocations(result.alternatives.map((i:number)=>({...loc,i,version:d.version})))
    } else notice('未找到精确匹配，可将笔记关联到当前阅读位置。')
  }
  return <div className="editor">
    <div className="button-row">
      <span className="muted ellipsis">{titleOf(d)}</span><span className="spacer"/>
      <label className="inline-check"><input type="checkbox" checked={!!note.private} onChange={e=>update({private:e.target.checked})}/>私密笔记</label>
    </div>
    {note.quote && <blockquote>{note.quote}</blockquote>}
    <input type="text" placeholder="标题（可选）" value={note.title} onChange={e=>update({title:e.target.value})}/>
    <div className="button-row">
      <select aria-label="笔记类型" value={note.kind} onChange={e=>update({kind:e.target.value})}>
        {Object.entries(noteKinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select>
      <button onClick={()=>setPreview(!preview)}>{preview?'编辑':'预览 Markdown'}</button>
      <span className="spacer"/><span className="muted small">{state}</span>
    </div>
    {preview ? <Markdown text={note.text}/> :
      <textarea autoFocus value={note.text} rows={8} placeholder="写下自己的理解或疑问…" onChange={e=>update({text:e.target.value})}/>}
    <input type="text" value={tags} placeholder="标签，用逗号分隔" onChange={e=>{
      setTags(e.target.value)
      update({tags:[...new Set(e.target.value.split(/[,，]/).map(v=>v.trim()).filter(Boolean))]})
    }}/>
    {(!d || (note.loc?.version && note.loc.version!==d.version)) && <div className="button-row">
      {d && <button onClick={()=>void locate().catch(fail)}>重新匹配原文</button>}
      <button onClick={()=>update({doc:m.active,loc:m.cursor.current,parts:[]})}>关联到当前阅读位置</button>
      {locations.map(p=><button key={p.i} onClick={()=>void locate(p.i).catch(fail)}>第 {p.i+1} 段</button>)}
    </div>}
    <div className="button-row">
      <button onClick={()=>navigator.clipboard.writeText([note.quote,note.text].filter(Boolean).join('\n\n')).then(()=>notice('已复制')).catch(fail)}><Copy size={14}/>复制</button>
      {note.kind==='question' && <label className="inline-check"><input type="checkbox" checked={note.tags?.includes('已解决')||false}
        onChange={e=>{
          const next=(note.tags || []).filter(t=>t!=='已解决')
          if(e.target.checked) next.push('已解决')
          update({tags:next})
          setTags(next.join('，'))
        }}/>已解决</label>}
      <span className="spacer"/>
      {live?.saveState==='conflict' && !dirty.current ? <>
        <span className="small muted">其他窗口已修改原笔记</span><KeepDraft note={live} close/>
      </> : <button className="primary" disabled={busy || (!note.quote && !note.title.trim() && !note.text.trim())} onClick={finish}>保存并关闭 <ChevronRight size={16}/></button>}
    </div>
  </div>
}
