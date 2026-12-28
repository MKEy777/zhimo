import { useState } from 'react'
import { ArrowRight, BarChart3, BookOpen, Check, ChevronDown, ChevronRight, Circle, CircleCheck, Dot, FileText, History, ListChecks, Plus, RefreshCcw, Search } from 'lucide-react'
import { useReader, fail, notice } from './state'
import { dateLabel, idsOf, noteKinds, pad, roundLabel, timeLabel, titleOf, today, type Progress } from './model'
import { ClaimRow, ConceptLinks } from './Lookup'

export function StepIcon({progress,active=false}:{progress?:Progress;active?:boolean}) {
  if(progress?.done) return <CircleCheck className="complete" size={15}/>
  if(active) return <BookOpen className="active-book" size={15}/>
  if(progress?.percent) return <span className="part-progress" style={{background:'conic-gradient(var(--accent) '+progress.percent+'%,var(--line) 0)'}}/>
  return <Circle size={13} className="incomplete"/>
}

export function Plan() {
  const m=useReader()
  const [round,setRound]=useState(m.round)
  const [value,setValue]=useState('')
  const [filter,setFilter]=useState('')
  const byChapter=m.prefs.conceptOrder==='guide'
  const groups=m.readingRounds[round-1].groups
  const ids=groups.flatMap(g=>g.ids)
  const done=ids.filter(x=>m.progress[x]?.done).length
  const next=ids.find(x=>!m.progress[x]?.done)
  return <div className="plan-page">
    <div className="rounds">
      {m.lib.rounds.map((r,n)=>{
        const all=idsOf(r)
        const count=all.filter(x=>m.progress[x]?.done).length
        return <button key={n} aria-pressed={round===n+1} onClick={()=>{setRound(n+1);setFilter('')}}>
          <span className="mini-label">{roundLabel(n+1)}<span>{count} / {all.length}</span></span>
          <strong>{r.name}</strong><progress value={count} max={all.length}/>
        </button>
      })}
    </div>
    <div className="button-row">
      <span className="muted small">已完成 {done} 项，共 {ids.length} 项</span>
      {round===2 && <div className="segments">
        <button className={byChapter?'on':''} onClick={()=>m.configure({conceptOrder:'guide'})}>按读本章节</button>
        <button className={!byChapter?'on':''} onClick={()=>m.configure({conceptOrder:'topics'})}>按主题</button>
      </div>}
      <span className="spacer"/>
      <select aria-label="按阅读状态筛选" value={filter} onChange={e=>setFilter(e.target.value)}>
        <option value="">全部进度</option><option value="new">未开始</option><option value="started">阅读中</option>
        <option value="done">已完成</option><option value="reread">需要重读</option>
        {round===2 && <option value="unmastered">尚未掌握</option>}
      </select>
      {next && <button className="primary" onClick={()=>m.go(next)}>首个未完成项<ArrowRight size={15}/></button>}
    </div>
    {round===4 && <form className="filters" onSubmit={e=>{
      e.preventDefault()
      if(!value.trim()) return
      const id='custom'+m.prefs.custom.length
      m.configure({custom:[...m.prefs.custom,value.trim()]})
      setValue('')
      m.go(id)
    }}>
      <input value={value} onChange={e=>setValue(e.target.value)} placeholder="添加自己的研究问题" maxLength={240}/>
      <button type="submit"><Plus size={15}/>添加并写作</button>
    </form>}
    {groups.map((group,n)=>{
      const display=group.ids.filter(id=>{
        const state=m.progress[id]
        if(filter==='new') return !state?.pos && !state?.done
        if(filter==='started') return state?.pos && !state.done
        if(filter==='done') return state?.done
        if(filter==='reread') return state?.reread
        if(filter==='unmastered') return state?.mastery!=='已经掌握'
        return true
      })
      if(!display.length) return null
      const book=round===3 && m.lib.books.find(b=>b.docs.includes(group.ids[0]))
      return <section className="course-group" key={n}>
        <h3>{group.title}
          {book && <button onClick={()=>m.go(book.note)}><FileText size={14}/>单书笔记</button>}
        </h3>
        {display.map(id=>{
          const d=m.lib.docs[id]
          const s=m.progress[id]
          return <div className="course-row" key={id}>
            <button aria-label={(s?.done?'撤销已读 ':'标为已读 ')+d.title} onClick={()=>m.updateProgress(id,{done:!s?.done})}>
              <StepIcon progress={s}/></button>
            <button className="row-main" onClick={()=>m.go(id)}>
              {d.number!==undefined && <span className="num">{pad(d.number)}</span>}
              <span>{d.title}</span><span className="spacer"/>
              {s?.reread && <span className="small muted">重读</span>}
              {s?.mastery && <span className="small muted">{s.mastery}</span>}
              <span className="small muted">{s?.done?'已读':s?.pos?(s.percent || 0)+'%':'未开始'}</span>
              <ChevronRight size={16}/>
            </button>
          </div>
        })}
      </section>
    })}
  </div>
}

const covers=['#515f64','#404f61','#816c5b','#486359','#6e504a','#47536a','#546159','#574b51','#61717e','#525049','#615d4b','#3f514d']
export function Books() {
  const m=useReader()
  const [selected,setSelected]=useState(m.tab)
  const [query,setQuery]=useState('')
  const book=m.lib.books.find(b=>b.id===selected)
  const books=m.lib.books.filter(b=>(b.title+b.author).toLowerCase().includes(query.toLowerCase()))
  if (book) {
    const related=m.claims.filter(c=>c.book===book.id)
    return <div className="book-details">
      <button className="text-action" onClick={()=>setSelected('')}>‹ 全部书目</button>
      <h2>{book.title}</h2><div className="small muted">{book.author}</div>
      <p>{book.hint || '术语与版本核对'}</p>
      <div className="button-row">
        {book.note && <button className="secondary" onClick={()=>m.go(book.note)}><FileText size={15}/>单书笔记</button>}
        {book.docs.map(id=><button key={id} className="primary" onClick={()=>m.go(id)}>
          <BookOpen size={15}/>{book.docs.length>1?m.lib.docs[id].title:'阅读原著'}{m.progress[id]?.percent?' · '+m.progress[id].percent+'%':''}</button>)}
        <button onClick={()=>m.search('','book:'+book.id)}><Search size={16}/>搜本书</button>
        {!book.ref && <button onClick={()=>m.open('knowledge','matrix')}>跨书对照</button>}
      </div>
      {book.docs.map(id=><details key={id} className="contents">
        <summary>{titleOf(m.lib.docs[id])} · 目录<ChevronDown size={16}/></summary>
        <div className="link-list">{m.lib.docs[id].toc.map((item,i)=><button className={item.level===3?'sub':''}
          onClick={()=>m.go({doc:id,i:item.i,dy:28})} key={i}>{item.title}</button>)}</div>
      </details>)}
      {!!book.chapters.length && <><h3>关联读本</h3><div className="chiplist">
        {book.chapters.map(id=><button className="chip" onClick={()=>m.go(id)} key={id}>{m.lib.docs[id].title}</button>)}</div></>}
      <ConceptLinks title="关联概念" ids={m.lib.docs[book.docs[0]]?.concepts}/>
      {!!related.length && <><h3>全书命题 · {related.length}</h3>{related.map(c=><ClaimRow key={c.id} claim={c}/>)}</>}
    </div>
  }
  return <div className="bookshelf">
    <input type="search" placeholder="查找书名、作者" value={query} onChange={e=>setQuery(e.target.value)}/>
    {[false,true].map(ref=><section key={Number(ref)}>
      <h3>{ref?'外文核对':'主读书目'}</h3>
      <div className="book-grid">
        {books.filter(b=>b.ref===ref).map(b=>{
          const index=m.lib.books.indexOf(b)
          const total=b.docs.reduce((s,id)=>s+m.lib.docs[id].chars,0)
          const read=b.docs.reduce((s,id)=>s+m.lib.docs[id].chars*(m.progress[id]?.done?100:(m.progress[id]?.percent || 0)),0)
          return <button key={b.id} onClick={()=>setSelected(b.id)}>
            <div className="cover" style={{backgroundColor:covers[index%covers.length]}}>
              <span>{b.author}</span><strong>{b.title}</strong>
              <div className="cover-foot">{b.docs.length===3?'全三卷':b.ref?'参考版':'中文本'}</div>
            </div>
            <span className="book-status">{read?Math.round(read/total)+'%':'未开始'}<ChevronRight size={14}/></span>
          </button>
        })}
      </div>
    </section>)}
    {!books.length && <div className="empty">没有找到这本书</div>}
  </div>
}

export function Statistics() {
  const m=useReader()
  const [tab,setTab]=useState(m.tab || 'summary')
  const totals=new Map<string,number>()
  for(const s of m.sessions) totals.set(s.date,(totals.get(s.date)||0)+s.seconds)
  const seconds=[...totals.values()].reduce((s,v)=>s+v,0)
  const monday=new Date()
  monday.setDate(monday.getDate() - (monday.getDay()+6)%7)
  const weekStart=[monday.getFullYear(),pad(monday.getMonth()+1),pad(monday.getDate())].join('-')
  const week=[...totals].reduce((sum,[day,value])=>sum+(day>=weekStart && day<=today()?value:0),0)
  const chars=Math.round(m.sessions.reduce((sum,s)=>sum+s.chars,0))
  const history = Object.keys(m.progress).filter(id=>m.lib.docs[id] && m.progress[id].pos)
    .sort((a,b)=>(m.progress[b].updated || 0)-(m.progress[a].updated || 0))
  const pending=Object.values(m.reviews).filter(r=>r.enabled || (r.snoozeUntil || 0)>Date.now())
    .sort((a,b)=>(a.snoozeUntil || a.due)-(b.snoozeUntil || b.due))
  const reviewIds=[...new Set([...m.reviewList,...pending.map(r=>r.doc)])].filter(id=>m.lib.docs[id])
  const concepts=idsOf(m.lib.rounds[1])
  const terms=Object.values(m.lib.docs).filter(d=>d.kind==='term')
  const completed=Object.values(m.reviews).flatMap(r=>(r.history || []).map(date=>({date,doc:r.doc})))
    .filter(r=>m.lib.docs[r.doc]).sort((a,b)=>b.date-a.date)
  const reason=(id:string)=>{
    const r=m.reviews[id]
    if((r?.snoozeUntil || 0)>Date.now()) return '明天再看'
    if(r?.enabled && r.due>Date.now()) return dateLabel(r.due)
    if(m.notes.some(n=>n.doc===id && n.kind==='question' && !n.deleted && !n.tags?.includes('已解决'))) return '待解疑问'
    if(m.progress[id]?.reread) return '需要重读'
    if(m.progress[id]?.mastery==='尚有疑问') return '尚有疑问'
    if(m.progress[id]?.needsPractice) return '自测待巩固'
    if((m.progress[id]?.lookups||0)>=3 && m.progress[id]?.needsPractice!==false) return '多次查阅'
    if(m.lib.docs[id].kind==='term' && !r?.enabled) return '相关基础概念'
    return '今天复习'
  }
  return <div className="stats">
    <div className="tabs">
      <button className={tab==='summary'?'on':''} onClick={()=>setTab('summary')}><BarChart3 size={16}/>概览</button>
      {m.prefs.reviewEnabled && (m.reviewList.length>0 || tab==='suggestions') &&
        <button className={tab==='suggestions'?'on':''} onClick={()=>setTab('suggestions')}>今日建议</button>}
      <button className={tab==='reviews'?'on':''} onClick={()=>setTab('reviews')}><RefreshCcw size={16}/>复习</button>
      <button className={tab==='history'?'on':''} onClick={()=>setTab('history')}><History size={16}/>历史</button>
    </div>
    {tab==='summary' && <>
      <div className="metric-grid">
        <div><span>今天阅读</span><strong>{timeLabel(totals.get(today())||0)}</strong></div>
        <div><span>本周阅读</span><strong>{timeLabel(week)}</strong></div>
        <div><span>累计阅读</span><strong>{timeLabel(seconds)}</strong></div>
        <div><span>累计浏览字数</span><strong>{chars.toLocaleString('zh-CN')} 字</strong></div>
      </div>
      <h3>各轮进度</h3>
      {m.lib.rounds.map((r,n)=>{
        const ids=idsOf(r)
        const done=ids.filter(id=>m.progress[id]?.done).length
        const remaining=ids.reduce((sum,id)=>sum+(m.progress[id]?.done?0:m.lib.docs[id].chars*(1-(m.progress[id]?.percent || 0)/100)),0)
        return <div key={n} className="round-progress">
          <span>{r.name}</span><progress value={done} max={ids.length}/><span>{done}/{ids.length}</span>
          <span>{n<3?'约余 '+timeLabel(remaining/m.speed*60):'自由写作'}</span>
        </div>
      })}
      <p className="muted small">按每分钟 {m.speed} 字估算。阅读记录满 3 分钟后，使用近期阅读速度。</p>
      <h3>概念掌握 · {concepts.filter(id=>m.progress[id]?.mastery==='已经掌握').length} / {concepts.length}</h3>
      <div className="chiplist">{['已经掌握','基本理解','尚有疑问','未评价'].map(t=><button key={t} className="chip" onClick={()=>m.open('knowledge','mastery:'+t)}>
        {t} · {concepts.filter(id=>(m.progress[id]?.mastery || '未评价')===t).length}</button>)}</div>
      <h3>独立概念 · {terms.filter(d=>m.progress[d.id]?.mastery==='已经掌握').length} / {terms.length}</h3>
      <div className="chiplist">{['已经掌握','基本理解','尚有疑问','未评价'].map(t=><button key={t} className="chip" onClick={()=>m.open('knowledge','terms:'+t)}>
        {t} · {terms.filter(d=>(m.progress[d.id]?.mastery || '未评价')===t).length}</button>)}</div>
      <h3>笔记与思考 · {m.notes.filter(n=>!n.deleted).length} 条</h3>
      <div className="chiplist">{Object.entries(noteKinds).map(([k,label])=>
        <button key={k} className="chip" onClick={()=>m.open('notes',k)}>{label} · {m.notes.filter(x=>!x.deleted && x.kind===k).length}</button>)}</div>
    </>}
    {tab==='suggestions' && <>
      <p className="muted small">结合疑问、自测、重读、多次查阅、复习日期与相关基础概念，在本机选出最多三项。</p>
      {m.reviewList.slice(0,3).map(id=><div key={id} className="review-line">
        <button className="row-main" onClick={()=>m.go(id)}>{titleOf(m.lib.docs[id])}<ArrowRight size={14}/></button>
        <span className="small muted">{reason(id)}</span>
        <div className="button-row">
          <button onClick={()=>m.open('practice',id)}>回顾</button>
          <button onClick={()=>void m.snooze(id).catch(fail)}>明天再看</button>
        </div>
      </div>)}
      {!m.reviewList.length && <div className="empty">今天没有待复习的内容。</div>}
      <div className="button-row">
        <button className="text-action" onClick={()=>setTab('reviews')}>全部复习记录</button>
        <span className="spacer"/>
        <button onClick={()=>m.setPopup(null)}>继续阅读</button>
      </div>
    </>}
    {tab==='reviews' && <>
      {reviewIds.map(id=>{
        const r=m.reviews[id]
        return <div key={id} className="review-line">
          <button className="row-main" onClick={()=>m.go(id)}>{titleOf(m.lib.docs[id])}<ArrowRight size={14}/></button>
          <span className="small muted">{reason(id)}</span>
          <div className="button-row">
            <button onClick={()=>m.open('practice',id)}>回顾</button>
            <button onClick={()=>void m.review(id,r?.enabled?r.stage+1:0).catch(fail)}>{r?.enabled?'复习完成':'加入计划'}</button>
            {r?.enabled && <button onClick={()=>void m.review(id,0,false).catch(fail)}>移除</button>}
          </div>
        </div>
      })}
      {!reviewIds.length && <div className="empty"><ListChecks size={28}/>在篇末标记「需要重读」或「加入复习」，即可在这里查阅。</div>}
      <button className="text-action" onClick={()=>m.ask('根据已读内容和我的疑问，请给出三条可选的复习建议。')}>请导师给出建议 <ArrowRight size={15}/></button>
      {completed.length>0 && <><h3>复习历史</h3><div className="link-list">
        {completed.map(({doc,date},i)=><button key={i} onClick={()=>m.go(doc)}>
          <span className="small muted">{new Date(date).toLocaleString('zh-CN')}</span>{titleOf(m.lib.docs[doc])}
        </button>)}
      </div></>}
    </>}
    {tab==='history' && <>
      <h3>按日期</h3>
      {[...totals.keys()].sort().reverse().map(date=><details key={date} className="contents">
        <summary>{date}　{timeLabel(totals.get(date)!)}<ChevronDown size={16}/></summary>
        <div className="link-list">{m.sessions.filter(s=>s.date===date && m.lib.docs[s.doc]).map(s=>
          <button key={s.id} onClick={()=>m.go(s.pos || s.doc)}>{titleOf(m.lib.docs[s.doc])}
            {s.pos && <span className="small muted">第 {s.pos.i+1} 段</span>}
            <span className="spacer"/>{timeLabel(s.seconds)}</button>)}</div>
      </details>)}
      <h3>最近阅读</h3>
      <div className="link-list">{history.map(id=><button key={id} onClick={()=>m.go(id)}>
        {dateLabel(m.progress[id].updated)}<Dot size={14}/>{titleOf(m.lib.docs[id])}<span className="spacer"/>{m.progress[id].percent}%</button>)}</div>
    </>}
  </div>
}
