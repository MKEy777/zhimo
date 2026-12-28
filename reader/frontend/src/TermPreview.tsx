import { useId, useLayoutEffect, useRef } from 'react'
import { ArrowUpRight, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import { getBook, type Library } from './model'
import './termReader.css'

export type TermPeek = { trigger:HTMLElement; choose:boolean }

export function termTrigger(target:EventTarget|null) {
  return target instanceof Element && !target.closest('[data-note]') ? target.closest<HTMLElement>('[data-term-ids]') : null
}

export function TermPreview({peek,lib,onChoose,onDismiss,onEnter,onLeave}:{
  peek:TermPeek; lib:Library; onChoose:(id:string)=>void; onDismiss:()=>void
  onEnter:()=>void; onLeave:()=>void
}) {
  const {trigger,choose}=peek
  const id=useId()
  const flyout=useRef<HTMLDivElement>(null)
  const dismiss=useRef(onDismiss)
  dismiss.current=onDismiss
  const candidates=(trigger.dataset.termIds || '').split(',').map(id=>lib.docs[id]).filter(Boolean)
  const label=trigger.dataset.termLabel || trigger.textContent

  function returnFocus() {
    if (trigger.isConnected) trigger.focus({preventScroll:true})
    dismiss.current()
  }

  useLayoutEffect(()=>{
    const popup=flyout.current
    if (!popup) return
    const paper=trigger.closest('.paper-scroll')
    const position=()=>{
      const view=paper?.getBoundingClientRect()
      const rect=Array.from(trigger.getClientRects()).find(r=>!view ||
        r.bottom>view.top && r.top<view.bottom && r.right>view.left && r.left<view.right)
      if (!rect) { dismiss.current(); return }
      const width=popup.offsetWidth, height=popup.offsetHeight
      const left=Math.max(10,Math.min(rect.left,window.innerWidth-width-10))
      const top=rect.bottom+height+20<=window.innerHeight ? rect.bottom+8 : rect.top-height-8
      popup.style.left=left+'px'
      popup.style.top=Math.max(10,Math.min(top,window.innerHeight-height-10))+'px'
    }
    position()
    if (choose) popup.querySelector<HTMLElement>('.term-pick')?.focus({preventScroll:true})
    else trigger.setAttribute('aria-describedby',id)
    const outside=(e:PointerEvent)=>{
      if (e.target instanceof Node && !popup.contains(e.target) && !trigger.contains(e.target)) dismiss.current()
    }
    const escape=(e:KeyboardEvent)=>{
      if (e.defaultPrevented || e.key!=='Escape') return
      e.preventDefault()
      if (choose) returnFocus()
      else dismiss.current()
    }
    paper?.addEventListener('scroll',position)
    window.addEventListener('resize',position)
    document.addEventListener('pointerdown',outside)
    document.addEventListener('keydown',escape)
    return ()=>{
      if (trigger.getAttribute('aria-describedby')===id) trigger.removeAttribute('aria-describedby')
      paper?.removeEventListener('scroll',position)
      window.removeEventListener('resize',position)
      document.removeEventListener('pointerdown',outside)
      document.removeEventListener('keydown',escape)
    }
  },[choose,id,trigger])

  const portal=trigger.closest('.zhimo')
  if (!portal || !candidates.length) return null
  return createPortal(<div ref={flyout} id={id} className={'term-flyout'+(choose ? ' term-chooser' : '')}
    role={choose?'dialog':'tooltip'} aria-labelledby={choose ? id+'-title' : undefined}
    onPointerEnter={onEnter} onPointerLeave={onLeave} onBlur={e=>{
      if(choose && e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) onDismiss()
    }}>
    <div className="term-flyout-head">
      <strong id={id+'-title'}>{label}</strong>
      {choose && <button aria-label="取消选择释义" onClick={returnFocus}><X size={15}/></button>}
    </div>
    {candidates.slice(0,choose ? candidates.length : 2).map(doc=>{
      const book=getBook(lib,doc.book)
      const source=[doc.author || book?.author,book?.title].filter(Boolean).join(' · ')
      const info=<><span className="term-flyout-source">{source || doc.title}</span>
        <span className="term-flyout-definition">{doc.definition || doc.title}</span></>
      return choose ? <button className="term-pick" key={doc.id} onClick={()=>onChoose(doc.id)}>
        <span>{info}</span><ArrowUpRight size={15} aria-hidden="true"/>
      </button> : <div className="term-flyout-sense" key={doc.id}>{info}</div>
    })}
    {!choose && candidates.length>1 && <p className="term-flyout-hint">{candidates.length} 个释义 · 点击或按回车选择</p>}
  </div>,portal)
}
