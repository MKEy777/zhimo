import { useState, type KeyboardEvent, type RefObject } from 'react'
import { BookOpen, Library, MessageCircle, X, type LucideIcon } from 'lucide-react'
import type { ResearchMode } from '../shared/research'
import { ComposerPopup } from './composer-popup'

export type ComposerSkill = 'chat' | ResearchMode
export type ComposerCommand = {
  command: string; label: string; hint: string; icon: LucideIcon; run(): void; unavailable?: string
}

const choices = [
  { id: 'chat', label: '普通对话', hint: '直接提问，不加载技能', command: 'chat', icon: MessageCircle },
  { id: 'light', label: '轻量研究', hint: '围绕一个问题整理研究报告', command: 'light', icon: BookOpen },
  { id: 'deep', label: '深度研究', hint: '分章节研读原著，编成读本', command: 'deep', icon: Library },
] as const

export function useSkills(editor: RefObject<HTMLTextAreaElement | null>, text: string, edit: (value: string) => void,
  mode: ComposerSkill | undefined, setMode: (value?: ComposerSkill) => void, enabled: boolean,
  commands: ComposerCommand[] = []) {
  const [closed, setClosed] = useState(false)
  const [cursor, setCursor] = useState(0)
  const match = text.match(/^[/／]([\p{L}\p{N}-]*)[ \t]*$/u)
  const query = match?.[1].toLowerCase() ?? ''
  const items: ComposerCommand[] = [
    ...(enabled ? choices.map(choice => ({ ...choice, run: () => setMode(choice.id) })) : []),
    ...commands,
  ].filter(item => item.label.includes(query) || item.command.startsWith(query))
  const open = (enabled || commands.length > 0) && !closed && !!match
  function choose(value?: ComposerSkill) {
    setMode(value)
    if (match) edit('')
    setClosed(true)
    editor.current?.focus()
  }
  function run(item?: ComposerCommand) {
    if (!item || item.unavailable) return
    edit('')
    setClosed(true)
    editor.current?.focus()
    item.run()
  }
  function submit() {
    if (!match || (!enabled && !commands.length)) return false
    if (open) run(items[cursor])
    else setClosed(false)
    return true
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return false
    if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) return false
    if (event.shiftKey || event.ctrlKey || event.metaKey || (event.key === 'Tab' && !items.length)) return false
    event.preventDefault()
    if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      setCursor((cursor + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length)
    } else if (!event.repeat) run(items[cursor])
    return true
  }
  const active = choices.find(item => item.id === mode)
  return {
    key, submit,
    change(value: string) { setClosed(false); setCursor(0); edit(value) },
    menu: open && <ComposerPopup anchor={editor} label="命令与技能" focus={false} className="skill-popup" close={() => setClosed(true)}>
      {items.map((item, i) => <button type="button" key={item.command} data-current={i === cursor}
        aria-disabled={Boolean(item.unavailable)}
        onMouseDown={event => event.preventDefault()} onClick={() => run(item)}>
        <item.icon size={16} />{item.label}<small>{item.unavailable || item.hint}</small><code>/{item.command}</code>
      </button>)}
      {!items.length && <p className="subtle" role="status">未找到 /{query}。输入 / 查看可用命令。</p>}
    </ComposerPopup>,
    chip: mode && mode !== 'chat' && active && <button type="button" className="active-skill" aria-label={'取消' + active.label} onClick={() => choose()}>
      <active.icon size={14} />{active.label}<X size={13} />
    </button>,
  }
}
