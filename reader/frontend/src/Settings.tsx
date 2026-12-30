import { useEffect, useRef, useState } from 'react'
import { Check, Database, Download, Keyboard, Minus, Plus, RefreshCcw, RotateCcw, Settings2, Sparkles, Upload } from 'lucide-react'
import { api, download, send } from './api'
import { defaults, type Preferences } from './model'
import { fail, notice, useReader } from './state'
import { TutorSettings } from './Tutor'
import { saveAll } from './writes'

const themes=[
  ['paper','学术灰白','#F7F7F4'],['warm','暖色纸张','#f5ecd8'],['ink','纯黑白','#fff'],
  ['green','浅绿','#e5eee2'],['dark','深色','#242723'],
]
const fonts=[['serif','宋体'],['sans','黑体'],['kai','楷体'],['fang','仿宋']]
export function Toggle({label,value,onChange}:{label:string;value:boolean;onChange:(x:boolean)=>void}) {
  return <label className="toggle"><span>{label}</span>
    <input type="checkbox" role="switch" aria-label={label} checked={value} onChange={e=>onChange(e.target.checked)}/></label>
}

const sliders: [keyof Preferences,string,number,number,number,string][]=[
  ['leading','行高',1.4,2.6,0.05,''],['tracking','字距',0,0.2,0.005,' em'],
  ['spacing','段距',0.3,2,0.05,' em'],['width','栏宽',520,1100,10,' px'],
]
export function Format() {
  const m=useReader()
  const p=m.prefs
  return <div className="format-page">
    <div className="themes">
      {themes.map(([id,label,color])=><button className={p.theme===id?'on':''} key={id}
        onClick={()=>m.configure({theme:id})}>
        <span style={{background:color,color:id==='dark'?'white':'#1c201e'}}>{p.theme===id?<Check size={18}/>:'文'}</span>{label}</button>)}
    </div>
    <div className="form-row"><span>字体</span><div className="segments">
      {fonts.map(([id,label])=><button key={id} className={p.font===id?'on':''} onClick={()=>m.configure({font:id})}>{label}</button>)}
    </div></div>
    <div className="form-row">
      <span>字号</span>
      <button aria-label="减小字号" disabled={p.size<=14} onClick={()=>m.configure({size:p.size-1})}><Minus size={16}/></button>
      <input type="range" aria-label="字号" min="14" max="36" value={p.size} onChange={e=>m.configure({size:Number(e.target.value)})}/>
      <button aria-label="增大字号" disabled={p.size>=36} onClick={()=>m.configure({size:p.size+1})}><Plus size={16}/></button>
      <output>{p.size} px</output>
    </div>
    {sliders.map(([k,name,min,max,step,unit])=><label key={k} className="form-row">
      <span>{name}</span><input aria-label={name} type="range" min={min} max={max} step={step} value={Number(p[k])}
        onChange={e=>m.configure({[k]:Number(e.target.value)})}/><output>{String(p[k])+unit}</output>
    </label>)}
    <div className="form-row"><span>翻阅</span><div className="segments">
      {(['scroll','single','double'] as const).map((v,n)=><button key={v} className={p.page===v?'on':''}
        onClick={()=>m.configure({page:v})}>{['连续滚动','单页','双页'][n]}</button>)}
    </div></div>
    <Toggle value={p.indent} label="首行缩进" onChange={indent=>m.configure({indent})}/>
    <Toggle value={p.split} label="长段落分段显示" onChange={split=>m.configure({split})}/>
    <Toggle value={p.tips} label="自动标注概念" onChange={tips=>m.configure({tips})}/>
    <Toggle value={p.autoHide} label="自动隐藏工具栏" onChange={autoHide=>m.configure({autoHide})}/>
    <Toggle value={p.noMotion} label="关闭过渡动画" onChange={noMotion=>m.configure({noMotion})}/>
    <div className="button-row">
      <button onClick={()=>m.configure(Object.fromEntries(['theme','font','size','leading','tracking','spacing','width','indent','split','tips','page','autoHide','noMotion'].map(k=>[k,defaults[k as keyof Preferences]])))}>
        <RotateCcw size={14}/>恢复默认排版</button>
      <span className="spacer"/><button className="primary" onClick={()=>m.setPopup(null)}>完成</button>
    </div>
  </div>
}
type Backup={name:string;size:number;created:number}
function DataControls() {
  const m=useReader()
  const [files,setFiles]=useState<Backup[]>([])
  const [preview,setPreview]=useState<{file:string;notes:number;progress:number;conversations:number}>()
  const [busy,setBusy]=useState(false)
  const file=useRef<HTMLInputElement>(null)
  const load=()=>api<Backup[]>('/api/backups').then(setFiles).catch(fail)
  useEffect(()=>{void load()},[])
  async function backup(upload?:File) {
    setBusy(true)
    try {
      await saveAll()
      if(upload) {
        await api('/api/backups/import',{method:'POST',body:upload,headers:{'Content-Type':'application/octet-stream'}})
      } else await send('/api/backups',{})
      await load()
      notice(upload?'已导入备份，请预览后选择恢复。':'已创建本地备份')
    }catch(e){fail(e)}
    finally{setBusy(false)}
  }
  async function restore(){
    if(!preview) return
    setBusy(true)
    try {
      await saveAll()
      await send('/api/backups/'+encodeURIComponent(preview.file)+'/restore',{})
      location.reload()
    }catch(e){setBusy(false);fail(e)}
  }
  return <>
    <h3>导出学习记录</h3>
    <div className="button-row">
      <button className="secondary" onClick={()=>void saveAll().then(()=>download('/api/export/markdown','知墨笔记.md')).catch(fail)}><Download size={15}/>Markdown 笔记</button>
      <button className="secondary" onClick={()=>void saveAll().then(()=>download('/api/export/json','知墨学习记录.json')).catch(fail)}><Download size={15}/>JSON 记录</button>
    </div>
    <p className="small muted">导出包含私密笔记。完整恢复请使用下方的数据库备份。</p>
    <h3>本机备份</h3>
    <p className="small muted">每天首次启动时自动备份，保留最近 14 份每日备份。恢复前也会留存当前数据。</p>
    <div className="button-row">
      <button className="primary" disabled={busy} onClick={()=>void backup()}><Plus size={15}/>立即备份</button>
      <button disabled={busy} onClick={()=>file.current?.click()}><Upload size={15}/>导入数据库备份</button>
      <input ref={file} hidden type="file" onChange={e=>{if(e.target.files?.length)void backup(e.target.files[0]);e.target.value=''}}/>
    </div>
    {preview && <div className="backup-confirm">
      <p>将用 {preview.file} 替换当前学习记录。包含 {preview.notes} 条笔记、{preview.progress} 篇阅读进度和 {preview.conversations} 段对话。</p>
      <div className="button-row"><button className="primary" disabled={busy} onClick={restore}>确认恢复并重新加载</button>
        <button onClick={()=>setPreview(undefined)}>取消</button></div>
    </div>}
    {files.map(b=><div className="backup-row" key={b.name}>
      <div><strong>{new Date(b.created).toLocaleString('zh-CN')}</strong>
        <span className="mini-label">{b.name} · {Math.ceil(b.size/1024)} KB</span></div>
      <span className="spacer"/>
      <button aria-label={'下载 '+b.name} onClick={()=>void download('/api/backups/'+encodeURIComponent(b.name),b.name).catch(fail)}><Download size={15}/></button>
      <button disabled={busy} onClick={()=>void api('/api/backups/'+encodeURIComponent(b.name)+'/preview')
        .then(data=>setPreview({...data,file:b.name})).catch(fail)}>预览恢复</button>
    </div>)}
  </>
}
type Diagnostics={articles:number;qmd:boolean;dated:boolean;changed:boolean;corrected:number;alternatives:number;folder:string;errors:string[]}
function General() {
  const m=useReader()
  const [days,setDays]=useState(m.prefs.reviewDays.join('、'))
  const [info,setInfo]=useState<Diagnostics>()
  const [stopping,setStopping]=useState(false)
  useEffect(()=>{void api<Diagnostics>('/api/diagnostics').then(setInfo).catch(fail)},[])
  const refresh=async()=>{
    await saveAll()
    const data=await send('/api/library/refresh',{})
    if(data.changed) location.reload()
    else notice('书库已是最新版本')
  }
  return <>
    <h3>阅读与复习</h3>
    <button className="settings-link" onClick={()=>m.open('format')}>正文排版与主题 <span>调整</span></button>
    <Toggle value={m.prefs.reviewEnabled} label="显示复习建议" onChange={reviewEnabled=>m.configure({reviewEnabled})}/>
    <div className="form-row"><span>间隔天数</span>
      <input type="text" value={days} onChange={e=>setDays(e.target.value)}/>
      <button onClick={()=>{
        const numbers=days.trim().split(/[,\s，、]+/).map(Number)
        if(!numbers.length || numbers.some(n=>!Number.isInteger(n) || n<1 || n>3650)){notice('请输入 1 至 3650 之间的整数天数');return}
        m.configure({reviewDays:numbers});notice('复习间隔已更新')
      }}>保存</button>
    </div>
    <h3>本地运行状态</h3>
    {info && <div className="diagnostics">
      <p>书库收录 {info.articles} 份资料，{m.lib.claimCount} 条命题，{m.lib.anchorCount} 处引文。</p>
      <p>独立概念 {m.lib.termCount || 0} 个 · {!m.lib.termCount?'请退出旧版服务，再双击「启动旧书库.cmd」':m.lib.lexiconProblems?.length ? m.lib.lexiconProblems.length+' 项待核实，请查看概念索引':'未发现词库定位异常'}</p>
      <p>已校正 {info.corrected} 处引文位置，{info.alternatives} 处提供多个候选。</p>
      <p>QMD　{info.qmd?(info.dated?'索引早于部分文档，可按项目说明更新':'检索模型与索引可用'):'暂不可用，仍可精确查找'}</p>
      <p>本机学习记录　{info.folder}</p>
      {info.errors.length>0 && <details><summary>最近错误</summary><pre>{info.errors.join('\n')}</pre></details>}
    </div>}
    <div className="button-row">
      <button className="secondary" onClick={()=>void refresh().catch(fail)}><RefreshCcw size={15}/>{info?.changed?'加载资料更新':'检查书库更新'}</button>
      <span className="spacer"/>
      <button onClick={()=>setStopping(!stopping)}>退出本地服务</button>
    </div>
    {stopping && <div className="backup-confirm">
      <p>确定关闭知墨 Reader？下次双击「启动旧书库.cmd」即可继续阅读。</p>
      <div className="button-row"><button onClick={()=>setStopping(false)}>取消</button>
        <button className="primary" onClick={()=>{void saveAll().then(()=>send('/api/quit',{})).then(()=>{
          document.body.replaceChildren(Object.assign(document.createElement('p'),{textContent:'知墨 Reader 已退出。您可以关闭这个窗口。',className:'empty'}))
        }).catch(fail)}}>确认退出</button></div>
    </div>}
  </>
}

export function Settings(){
  const m=useReader()
  const [tab,setTab]=useState(m.tab||'general')
  return <div className="settings-page">
    <div className="tabs">
      <button className={tab==='general'?'on':''} onClick={()=>setTab('general')}><Settings2 size={15}/>通用</button>
      <button className={tab==='ai'?'on':''} onClick={()=>setTab('ai')}><Sparkles size={15}/>导师模型</button>
      <button className={tab==='data'?'on':''} onClick={()=>setTab('data')}><Database size={15}/>数据管理</button>
      <button className={tab==='keys'?'on':''} onClick={()=>setTab('keys')}><Keyboard size={15}/>快捷键</button>
    </div>
    {tab==='general' && <General/>}
    {tab==='ai' && <TutorSettings/>}
    {tab==='data' && <DataControls/>}
    {tab==='keys' && <div className="shortcuts">
      {[['搜索全部资料','Ctrl + K'],['当前篇章查找','Ctrl + F'],['添加书签','Ctrl + D'],['目录开关','M'],
        ['下一屏','空格 / Page Down / →'],['上一屏','Shift + 空格 / Page Up / ←'],['上下微调','↑ / ↓'],
        ['专注阅读','F'],['浏览器全屏','F11'],['返回上次位置','Alt + ←'],['关闭面板或退出专注','Esc']].map(([name,key])=>
        <div key={key}><span>{name}</span><kbd>{key}</kbd></div>)}
    </div>}
  </div>
}
