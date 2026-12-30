import { Component, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowLeft, ArrowRight, BarChart3, BookMarked, BookOpen, Bookmark, Check, ChevronDown, ChevronLeft, ChevronRight,
  Columns2, Expand, Focus, GraduationCap, LibraryBig, ListChecks, ListTree, Maximize, Minimize, Network,
  NotebookPen, PanelLeft, PanelLeftClose, PanelRight, Search, Settings as Cog, Sparkles, SquarePen, X,
} from 'lucide-react'
import { api } from './api'
import { Model, useReader, useReaderModel, fail, notice } from './state'
import { estimate, idsOf, kinds, pad, roundLabel, sectionAt, titleOf, type Library, type Place, type Panel, type Popup, type Snapshot } from './model'
import { ReadingPane } from './ReadingPane'
import { Answer, ChapterReview, Outline, SelectionTools, StudyControls } from './Article'
import { Books, Plan, Statistics, StepIcon } from './Course'
import { Editor, Notes } from './Notes'
import { Knowledge, SearchPage } from './Knowledge'
import { KnowledgePane, Resources } from './Lookup'
import { Format, Settings } from './Settings'
import './style.css'
import './panels.css'

function Toast() {
  const [message,setMessage]=useState('')
  useEffect(()=>{
    let id:number
    const show=(e:Event)=>{
      setMessage((e as CustomEvent<string>).detail)
      clearTimeout(id)
      id=window.setTimeout(()=>setMessage(''),3200)
    }
    window.addEventListener('reader-notice',show)
    return ()=>{clearTimeout(id);window.removeEventListener('reader-notice',show)}
  },[])
  return message ? <div className="toast" role="status">{message}</div> : null
}

function Raw({id}:{id:string}) {
  const [text,setText]=useState('')
  useEffect(()=>{ void api('/api/documents/'+id+'/raw').then(r=>setText(r.text)).catch(fail) },[id])
  return <pre className="raw">{text}</pre>
}

const names:Record<Popup,string>={
  plan:'阅读计划', library:'我的书库', knowledge:'知识库', notes:'我的笔记', stats:'阅读档案',
  format:'阅读排版', search:'搜索', settings:'设置', outline:'篇内目录', editor:'编辑笔记', practice:'阅读回顾',
  raw:'源文档', table:'表格', reading:'阅读', summary:'本篇资料',
}
function Modal({popup}:{popup:Popup}) {
  const m=useReader()
  const el=useRef<HTMLDivElement>(null)
  const [opener]=useState(()=>document.activeElement as HTMLElement | null)
  const close=()=>m.setPopup(null)
  useLayoutEffect(()=>{
    const body=el.current?.querySelector('.modal-body')
    if (!body || popup!=='summary' || !m.summaryView) return
    const expanded=new Set(m.summaryView.expanded)
    body.querySelectorAll<HTMLDetailsElement>('.claim').forEach(d=>{d.open=expanded.has(d.dataset.claim || '')})
    body.scrollTop=m.summaryView.scrollTop
  },[popup,m.summaryView])
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.key!=='Tab' || !el.current) return
      const nodes=Array.from(el.current.querySelectorAll<HTMLElement>('button,input,select,textarea,summary,a[href],[tabindex="0"]'))
        .filter(n=>!n.matches(':disabled') && n.getClientRects().length>0)
      if(!nodes.length) return
      const index=nodes.indexOf(document.activeElement as HTMLElement)
      if(index<0 || (e.shiftKey && index===0) || (!e.shiftKey && index===nodes.length-1)){
        e.preventDefault()
        nodes[e.shiftKey?nodes.length-1:0]?.focus()
      }
    }
    window.addEventListener('keydown',key)
    const previous=document.activeElement as HTMLElement | null
    if(!el.current?.contains(previous)) el.current?.focus()
    return ()=>{
      window.removeEventListener('keydown',key)
      if (opener?.isConnected) opener.focus({preventScroll:true})
    }
  },[popup])
  const d=m.lib.docs[m.tab] || m.doc
  return <div className={'modal-backdrop dialog-'+popup} onMouseDown={e=>{if(e.target===e.currentTarget)close()}}>
    <div className="modal" ref={el} tabIndex={-1} role="dialog" aria-modal="true" aria-label={names[popup]}>
      <div className="modal-head"><h2>{names[popup]}</h2><button aria-label="关闭窗口" onClick={close}><X size={20}/></button></div>
      <div className="modal-body">
        {popup==='plan' && <Plan/>}
        {popup==='library' && <Books/>}
        {popup==='knowledge' && <Knowledge/>}
        {popup==='notes' && <Notes/>}
        {popup==='stats' && <Statistics/>}
        {popup==='format' && <Format/>}
        {popup==='settings' && <Settings/>}
        {popup==='search' && <SearchPage/>}
        {popup==='editor' && <Editor/>}
        {popup==='outline' && <Outline doc={d}/>}
        {popup==='summary' && <Resources doc={d}/>}
        {popup==='table' && <div className="wide-table" dangerouslySetInnerHTML={{__html:m.table}}/>}
        {popup==='raw' && <Raw id={d.id}/>}
        {popup==='practice' && <>
          <h3>{d.title}</h3>
          {d.kind==='essay'?<Answer doc={d} index={0} question={d.title} essay/>:<ChapterReview doc={d}/>}
          <StudyControls id={d.id}/>
        </>}
      </div>
    </div>
  </div>
}

function Brand() {
  return <div className="brand">
    <span className="brand-mark" aria-hidden="true"><i/><i/><i/></span><span>知墨</span>
  </div>
}

function Topbar() {
  const m=useReader()
  const nav=[['reading',BookOpen,'阅读'],['plan',ListChecks,'计划'],['library',LibraryBig,'书库'],
             ['knowledge',Network,'知识库'],['notes',NotebookPen,'笔记']] as const
  return <header className="app-header">
    <Brand/>
    <nav aria-label="主导航">
      {nav.map(([key,Icon,label])=>
        <button key={key} className={m.popup===key||key==='reading' && !nav.some(v=>v[0]===m.popup)?'chosen':''}
          onClick={()=>{if(key==='reading'){m.show(null);m.setPopup(null)}else m.open(key)}}>
          <Icon size={17}/>{label}</button>)}
    </nav>
    <div className="top-tools">
      <button aria-label="搜索全部资料" className="search-btn" onClick={()=>m.search()} title="搜索全部资料 (Ctrl K)">
        <Search size={18}/><span>搜索</span><kbd>Ctrl K</kbd>
      </button>
      <i/>
      <button title="阅读排版" aria-label="阅读排版" onClick={()=>m.open('format')} className="text-size">Aa</button>
      <button aria-label="专注阅读" title="专注阅读 (F)" onClick={()=>m.setFocus(true)}><Maximize size={18}/></button>
      <button title="设置" aria-label="设置" onClick={()=>m.open('settings')}><Cog size={19}/></button>
    </div>
  </header>
}

function Sidebar() {
  const m=useReader()
  const round=m.readingRounds[m.round-1]
  const ids=idsOf(round)
  const done=ids.filter(id=>m.progress[id]?.done).length
  const [menu,setMenu]=useState(false)
  const [fold,setFold]=useState<Record<string,boolean>>({})
  const nav=useRef<HTMLElement>(null)
  const toggle=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const out=(e:MouseEvent)=>{if(!toggle.current?.contains(e.target as Node))setMenu(false)}
    document.addEventListener('mousedown',out)
    return ()=>document.removeEventListener('mousedown',out)
  },[])
  useLayoutEffect(()=>{
    const on=nav.current?.querySelector('.current')
    const box=nav.current?.getBoundingClientRect()
    if(!on || !box) return
    const r=on.getBoundingClientRect()
    if(r.bottom>box.bottom || r.top<box.top) on.scrollIntoView({block:'center'})
  },[m.active,m.round])
  return <aside className="sidebar" aria-label="阅读计划">
    <div className="side-head">
      <div className="side-title"><strong>阅读计划</strong><button aria-label="收起目录" title="收起目录 (M)" onClick={()=>m.configure({left:false})}><PanelLeftClose size={17}/></button></div>
      <div className="round-choice" ref={toggle}>
        <button onClick={()=>setMenu(!menu)} aria-expanded={menu}>
          <span>{roundLabel(m.round)}</span><span className="round-separator">·</span>{round.name}<ChevronDown size={15}/>
        </button>
        {menu && <div className="round-dropdown">{m.lib.rounds.map((r,n)=>
          <button key={n} className={m.round===n+1?'on':''} onClick={()=>{m.setRound(n+1);m.configure({round:n+1});setMenu(false)}}>
            {roundLabel(n+1)} · {r.name}<span className="spacer"/>{m.round===n+1 && <Check size={15}/>}</button>)}</div>}
      </div>
      <div className="side-progress"><span>已读 {done} / {ids.length} {['篇','张','卷册','题'][m.round-1]}</span><span>{Math.round(done*100/ids.length)}%</span></div>
      <progress max={ids.length} value={done}/>
    </div>
    <nav className="side-nav" ref={nav} aria-label="篇章目录">
      {round.groups.map((group,n)=>{
        const key=m.round+'-'+(m.round===2?m.prefs.conceptOrder:'')+'-'+n
        const book=m.round===3 && m.lib.books.find(b=>b.docs.includes(group.ids[0]))
        return <section key={key} className={group.title==='导读'?'guide-row':''}>
          {group.title!=='导读' && <button className="group-button" onClick={()=>setFold(prev=>({...prev,[key]:!prev[key]}))} aria-expanded={!fold[key]}>
            {(m.round===1 || m.round===2 && m.prefs.conceptOrder==='topics') && n+(m.round===2?1:0)<=4 && <span>{['','一','二','三','四'][n+(m.round===2?1:0)]}</span>}
            <strong>{group.title}</strong>
            {fold[key]?<ChevronRight size={14}/>:<ChevronDown size={14}/>}
          </button>}
          {book && !fold[key] && <button className="side-step" onClick={()=>m.go(book.note)}><span className="num">读</span>单书笔记</button>}
          {!fold[key] && group.ids.map(id=>{
            const d=m.lib.docs[id]
            const number=d.number!==undefined?pad(d.number):m.round===1?'':pad(ids.indexOf(id)+1)
            const current=id===m.active
            const review=d.kind==='map' && id!=='map5'
            return <button title={d.title} aria-current={current?'page':undefined}
              key={id} className={'side-step '+(current?'current ':'')+(review?'recap':'')}
              onClick={()=>m.go(id)}>
              <span className="num">{number || (review?<RefreshIcon/>:<BookMarked size={14}/>)}</span>
              <span className="side-name">{review?'本组回顾':titleOf(d)}</span>
              <StepIcon progress={m.progress[id]} active={current}/>
            </button>
          })}
        </section>
      })}
    </nav>
    <div className="side-foot">
      {m.prefs.reviewEnabled && m.reviewList.length>0 && <button className="review-link" onClick={()=>m.open('stats','suggestions')}>建议复习 · {Math.min(3,m.reviewList.length)} 项 <ChevronRight size={15}/></button>}
      <button onClick={()=>m.open('stats')}><BarChart3 size={17}/>阅读档案<ChevronRight size={15}/></button>
    </div>
  </aside>
}

function RefreshIcon(){
  return <span className="recap-icon" aria-hidden="true">↳</span>
}

function DragBar({left=false}:{left?:boolean}) {
  const m=useReader()
  return <div role="separator" aria-label={left?'调整目录宽度':'调整查阅宽度'} className={'dragbar '+(left?'left-drag':'right-drag')}
    onPointerDown={e=>{
      e.preventDefault()
      const start=e.clientX
      const move=(ev:PointerEvent)=>{
        const dx=ev.clientX-start
        m.configure(left?{leftWidth:Math.min(440,Math.max(240,m.prefs.leftWidth+dx))}
          :{rightWidth:Math.min(680, Math.max(340, m.prefs.rightWidth-dx))})
      }
      const end=()=>{
        window.removeEventListener('pointermove',move)
        window.removeEventListener('pointerup',end)
        window.removeEventListener('pointercancel',end)
      }
      window.addEventListener('pointermove',move)
      window.addEventListener('pointerup',end)
      window.addEventListener('pointercancel',end)
    }}/>
}

function ArticleBar({left}:{left:boolean}) {
  const m=useReader()
  const chapter=sectionAt(m.doc,m.currentIndex)
  const bookmark=m.notes.find(n=>n.kind==='bookmark' && !n.deleted && n.doc===m.active && n.loc?.i===m.currentIndex)
  return <div className="article-bar">
    {!left && <button className="open-sidebar" onClick={()=>{m.configure({left:true});if(m.panel)m.show(null)}} title="展开目录 (M)" aria-label="展开目录"><PanelLeft size={18}/></button>}
    {m.backStack.length>0 && <button title="返回上次位置 (Alt ←)" aria-label="返回上次位置" onClick={m.goBack}><ArrowLeft size={16}/></button>}
    {m.searchResult?.opened===m.active && <button title="返回搜索结果" aria-label="返回搜索结果" onClick={()=>m.open('search')}><Search size={16}/></button>}
    <div className="breadcrumb">
      <span>{m.reference?'独立查阅':m.doc.kind==='chapter'?'十书综合精华':kinds[m.doc.kind]}</span>
      <ChevronRight size={13}/>
      <span className="ellipsis">{m.doc.group || m.doc.title}</span>
      {chapter && m.currentIndex>0 && <><ChevronRight size={13}/><span className="ellipsis">{chapter}</span></>}
    </div>
    <span className="spacer"/>
    <button aria-label="篇内目录" title="篇内目录" onClick={()=>m.open('outline')}><ListTree size={17}/><span>篇内目录</span></button>
    <button title={bookmark?'移除书签':'添加书签 (Ctrl D)'} aria-label={bookmark?'移除书签':'添加书签'} className={bookmark?'on':''}
      onClick={()=>bookmark?void m.saveNote({...bookmark,deleted:true}).catch(fail):void m.mark('bookmark',undefined).catch(fail)}>
      <Bookmark size={17} fill={bookmark?'currentColor':'none'}/></button>
  </div>
}

function SideRail() {
  const m=useReader()
  const actions=[['lookup','查阅',BookMarked],['notes','笔记',SquarePen],['tutor','导师',Sparkles],['compare','对照',Columns2]] as const
  const toggle=(id:Panel)=>{
    if(m.panel===id) {m.show(null);return}
    if(id==='tutor') {
      const el=document.querySelector<HTMLElement>('.central [data-doc="'+m.active+'"][data-block="'+m.currentIndex+'"]')
      m.ask('',el?.textContent?.slice(0,1600) || '')
    } else if(id==='compare') m.split()
    else if(id==='lookup') m.inspect()
    else m.show(id)
  }
  return <div className="side-rail">
    {actions.map(([id,label,Icon])=><button key={id} className={id===m.panel?'on':''} onClick={()=>toggle(id)}>
      <Icon size={20}/><span>{label}</span></button>)}
  </div>
}

function Footbar() {
  const m=useReader()
  const index=m.sequence.indexOf(m.active)
  const prev=m.sequence[index-1], next=m.sequence[index+1]
  const min=estimate(m.doc.chars*(1-m.percent/100),m.speed)
  const [seek,setSeek]=useState<number>()
  const jump=(value:number)=>{
    setSeek(undefined)
    if(value===0){m.go({doc:m.active,i:0});return}
    if(value===100){m.go({doc:m.active,i:m.doc.count-1,end:true});return}
    if(m.active.startsWith('custom')){m.go({doc:m.active,i:0});return}
    void api<Place>('/api/documents/'+m.active+'/percent?value='+value)
      .then(loc=>m.go(loc)).catch(fail)
  }
  return <footer className="footbar">
    <button disabled={!prev} aria-label="上一篇" title={prev?titleOf(m.lib.docs[prev]):'已到开头'} onClick={()=>m.go(prev)}><ChevronLeft size={17}/>上一篇</button>
    <div className="read-meter">
      <span>本篇 {seek ?? m.percent}%</span>
      <input type="range" min="0" max="100" value={seek ?? m.percent} aria-label="本篇进度"
        style={{'--pct':(seek ?? m.percent)+'%'} as CSSProperties}
        onChange={e=>setSeek(Number(e.target.value))}
        onPointerUp={e=>jump(Number(e.currentTarget.value))}
        onKeyUp={e=>{if(seek!==undefined)jump(seek)}}/>
      <span>{m.percent>=100?'已到篇末':'约余 '+min+' 分钟'}</span>
    </div>
    <button disabled={!next} aria-label="下一篇" title={next?titleOf(m.lib.docs[next]):'已到末尾'} onClick={()=>m.go(next)}>下一篇<ChevronRight size={17}/></button>
  </footer>
}

function Workspace(){
  const m=useReader()
  const latest=useRef(m)
  latest.current=m
  const p=m.prefs
  const [viewport,setViewport]=useState(window.innerWidth)
  useEffect(()=>{
    const resize=()=>setViewport(window.innerWidth)
    window.addEventListener('resize',resize)
    return ()=>window.removeEventListener('resize',resize)
  },[])
  const enoughSpace = viewport>1200 && viewport>=p.leftWidth+p.rightWidth+530
  const left=p.left && (!m.panel || (m.panel!=='compare' && enoughSpace)) && !m.focus
  const [hidden,setHidden]=useState(false)
  useEffect(()=>{
    const handler=(e:KeyboardEvent)=>{
      const state=latest.current
      if(e.defaultPrevented) return
      if(e.key==='Escape'){
        if(state.popup)state.setPopup(null)
        else if(state.selection){state.setSelection(undefined);window.getSelection()?.removeAllRanges()}
        else if(state.focus)state.setFocus(false)
        else if(state.panel)state.show(null)
        else if(window.innerWidth<950 && state.prefs.left) {
          state.configure({left:false})
          requestAnimationFrame(()=>document.querySelector<HTMLElement>('.open-sidebar')?.focus())
        }
        return
      }
      if(state.popup || (e.target as Element).closest('input,textarea,select,[contenteditable]'))return
      const k=e.key.toLowerCase()
      if(e.ctrlKey || e.metaKey){
        if(k==='k' || k==='f'){e.preventDefault();state.search('',k==='f'?'doc:'+state.active:'all')}
        if(k==='d'){e.preventDefault();void state.mark('bookmark').catch(fail)}
        return
      }
      if(e.altKey && e.key==='ArrowLeft'){e.preventDefault();state.goBack()}
      if(k==='f') state.setFocus(!state.focus)
      if(k==='m'){
        const visible=!!document.querySelector('.sidebar')
        if (!visible && state.panel) state.show(null)
        state.configure({left:!visible})
      }
    }
    const dismiss=(e:MouseEvent)=>{
      if(!(e.target as Element).closest('.selection-tools'))latest.current.setSelection(undefined)
    }
    window.addEventListener('keydown',handler)
    window.addEventListener('mousedown',dismiss)
    return ()=>{window.removeEventListener('keydown',handler);window.removeEventListener('mousedown',dismiss)}
  },[])
  useEffect(()=>{
    if(!p.autoHide || m.popup || m.panel) {setHidden(false);return}
    let timer=window.setTimeout(()=>setHidden(true),2500)
    const reveal=(e:MouseEvent)=>{
      clearTimeout(timer)
      if(e.clientY<105 || e.clientY>window.innerHeight-90) setHidden(false)
      else timer=window.setTimeout(()=>setHidden(true),2000)
    }
    window.addEventListener('mousemove',reveal)
    return ()=>{clearTimeout(timer);window.removeEventListener('mousemove',reveal)}
  },[p.autoHide,m.popup,m.panel])
  const style={
    '--left':p.leftWidth+'px','--right':p.rightWidth+'px','--reading-size':p.size+'px','--width':p.width+'px',
    '--leading':p.leading,'--gap':p.spacing+'em','--tracking':p.tracking+'em','--indent':p.indent?'2em':'0em',
  } as CSSProperties
  return <div className={['zhimo','font-'+p.font,'theme-'+p.theme,m.focus?'focused':'',
    hidden?'auto-hidden':'',p.noMotion?'still':'',m.panel?'panel-open':'',m.panel==='compare'?'comparing':''].join(' ')} style={style}>
    {!m.focus && <Topbar/>}
    {m.lib.termCount===undefined && <div className="upgrade-notice" role="status">
      旧版服务仍在运行。请先保存笔记，在设置中退出本地服务，再双击「启动旧书库.cmd」启用独立概念。
      <button onClick={()=>m.open('settings')}>打开设置</button>
    </div>}
    <div className="desk">
      {left && <><Sidebar/><DragBar left/><button aria-label="关闭目录" className="drawer-curtain" onClick={()=>m.configure({left:false})}/></>}
      <div className="central">
        {!m.focus && <ArticleBar left={left}/>}
        <ReadingPane destination={m.target}/>
        {!m.focus && <Footbar/>}
      </div>
      {!m.focus && <>
        {m.panel && <><DragBar/><KnowledgePane/></>}
        <SideRail/>
      </>}
      {m.focus && <button className="exit-focus" aria-label="退出专注" title="退出专注 (Esc)" onClick={()=>m.setFocus(false)}><Minimize size={19}/></button>}
    </div>
    <SelectionTools/>
    {m.popup && <Modal key={m.popup} popup={m.popup}/>}
    <Toast/>
  </div>
}

function App({source,initial}:{source:Library;initial:Snapshot}) {
  const data=useReaderModel(source,initial)
  return <Model.Provider value={data}><Workspace/></Model.Provider>
}

class ErrorBoundary extends Component<{children: ReactNode},{error:string}> {
  state={error:''}
  static getDerivedStateFromError(err:Error){return {error:err.message}}
  render(){
    if(this.state.error) return <div className="start-screen"><p>阅读器遇到问题</p>{this.state.error}<button onClick={()=>location.reload()}>重新打开</button></div>
    return this.props.children
  }
}
function Start(){
  const [state,setState]=useState<[Library,Snapshot]>()
  const [error,setError]=useState('')
  useEffect(()=>{
    void Promise.all([api<Library>('/api/library'),api<Snapshot>('/api/state')])
      .then(([library,data])=>{
        if(data.settings.left===undefined && window.innerWidth<950)data.settings.left=false
        setState([library,data])
      }).catch(e=>setError(e.message))
  },[])
  return state?<App source={state[0]} initial={state[1]}/>:
    <div className="start-screen"><Brand/>{error?<><p>{error}</p><button onClick={()=>location.reload()}>重新连接</button></>:<div className="spinner"/>}</div>
}
createRoot(document.getElementById('root')!).render(<ErrorBoundary><Start/></ErrorBoundary>)
