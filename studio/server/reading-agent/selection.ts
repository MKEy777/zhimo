import { requestsNoteLookup } from '../../shared/note-intent.js'
import { validRange, type NoteTarget } from '../../shared/location.js'
import type { AgentRequest, Chapter, Paragraph, Passage, ReadingBundle } from '../../shared/types.js'
import type { PassageRange, PersonalChange } from '../../shared/workbench.js'
import { AgentProblem } from '../agent/problem.js'

export const MAX_SELECTION_CHARS = 12_000
export const MAX_SELECTION_PARTS = 200

export interface ResolvedSelectionPart {
  part: Passage
  chapter: Chapter
  block: Paragraph
  chapterIndex: number
  blockIndex: number
  flatIndex: number
}

export interface ValidatedSelection {
  chapter?: Chapter
  block?: Paragraph
  range?: PassageRange
  parts: ResolvedSelectionPart[]
}

export interface TurnIntentAnalysis {
  explicitNoteRead: boolean
  explicitCharts: boolean
  explicitWrite: boolean
  explicitRewrite: boolean
  explicitPreferencesManage: boolean
  explicitNavigation: boolean
  allowedChanges: ReadonlySet<PersonalChange['kind']>
  globalPreference: boolean
  saveArtifactAsNote: boolean
  isComplexCombo: boolean
}

function buildFlatIndex(bundle: ReadingBundle) {
  const chaptersById = new Map<string, { chapter: Chapter; chapterIndex: number }>()
  const blocksByKey = new Map<string, { chapter: Chapter; block: Paragraph; chapterIndex: number; blockIndex: number; flatIndex: number }>()
  let flatIndex = 0
  bundle.group.chapters.forEach((chapter, chapterIndex) => {
    chaptersById.set(chapter.id, { chapter, chapterIndex })
    chapter.blocks.forEach((block, blockIndex) => {
      blocksByKey.set(`${chapter.id}\0${block.id}`, { chapter, block, chapterIndex, blockIndex, flatIndex: flatIndex++ })
    })
  })
  return { chaptersById, blocksByKey }
}

function samePassage(a: Passage, b: Passage): boolean {
  return a.chapterId === b.chapterId && a.blockId === b.blockId && a.from === b.from && a.to === b.to && a.text === b.text
}

export function validateReadingSelection(
  bundle: ReadingBundle,
  request: Omit<AgentRequest, 'context'>,
  options: { allowStructuredRewrite: boolean },
): ValidatedSelection {
  const { passage, range } = request
  const { chaptersById, blocksByKey } = buildFlatIndex(bundle)

  if (request.intent === 'rewrite' && !passage && !range) {
    throw new AgentProblem(422, options.allowStructuredRewrite ? '请先划选要改写的文字。' : '请先划选同一段内要改写的文字。')
  }

  if (!passage && !range) {
    if (!request.chapterId) return { parts: [] }
    const found = chaptersById.get(request.chapterId)
    if (!found) throw new AgentProblem(404, '在当前书组找不到这个章节。')
    return { chapter: found.chapter, parts: [] }
  }

  if (range) {
    if (!range.parts.length) throw new AgentProblem(422, '选区不能为空，请重新划选。')
    if (range.parts.length > MAX_SELECTION_PARTS) throw new AgentProblem(422, '选区包含的段落过多，请缩小范围后重试。')
    if (passage && !samePassage(passage, range.parts[0])) {
      throw new AgentProblem(422, '选区参数与单段选区不一致，请重新划选。')
    }
    const totalChars = range.parts.reduce((sum, part) => sum + part.text.length, 0)
    if (totalChars > MAX_SELECTION_CHARS) {
      throw new AgentProblem(422, `单次选区不能超过 ${MAX_SELECTION_CHARS.toLocaleString('zh-CN')} 个字符。`)
    }

    const resolved: ResolvedSelectionPart[] = []
    for (let i = 0; i < range.parts.length; i++) {
      const part = range.parts[i]
      if (!chaptersById.has(part.chapterId)) throw new AgentProblem(404, '在当前书组找不到这个章节。')
      const entry = blocksByKey.get(`${part.chapterId}\0${part.blockId}`)
      if (!entry) throw new AgentProblem(404, '在当前书组找不到选中的段落。')
      if (!validRange(entry.block.text, part.from, part.to, part.text)) {
        throw new AgentProblem(409, '选区与读本内容不一致，请重新划选。')
      }
      if (i > 0) {
        const prev = resolved[i - 1]
        if (entry.flatIndex <= prev.flatIndex) {
          throw new AgentProblem(422, '选区段落顺序无效，请重新划选。')
        }
        if (entry.flatIndex !== prev.flatIndex + 1) {
          throw new AgentProblem(422, '多段选区必须按阅读顺序连续选择，请重新划选。')
        }
      }
      if (range.parts.length > 1) {
        if (i === 0 && part.to !== entry.block.text.length) {
          throw new AgentProblem(422, '多段选区的首段应延续至段尾，请重新划选。')
        }
        if (i > 0 && i < range.parts.length - 1 && (part.from !== 0 || part.to !== entry.block.text.length)) {
          throw new AgentProblem(422, '多段选区的中间段落不完整，请重新划选。')
        }
        if (i === range.parts.length - 1 && part.from !== 0) {
          throw new AgentProblem(422, '多段选区的末段应从段首开始，请重新划选。')
        }
      }
      resolved.push({ part, ...entry })
    }

    const combinedText = resolved.map(item => item.part.text).join('')
    if (!combinedText.trim()) throw new AgentProblem(409, '选区与读本内容不一致，请重新划选。')

    if (request.chapterId) {
      if (!chaptersById.has(request.chapterId)) throw new AgentProblem(404, '在当前书组找不到这个章节。')
      if (!resolved.some(item => item.chapter.id === request.chapterId)) {
        throw new AgentProblem(422, '选区与阅读章节不一致，请重新划选。')
      }
    }

    if (!options.allowStructuredRewrite && request.intent === 'rewrite') {
      if (resolved.length !== 1 || resolved[0].block.kind !== 'p') {
        throw new AgentProblem(422, '请选择同一正文段落内的文字进行改写。')
      }
    }

    return {
      chapter: resolved[0].chapter,
      block: resolved.length === 1 ? resolved[0].block : undefined,
      range,
      parts: resolved,
    }
  }

  // Legacy single-passage selection
  const single = passage!
  if (request.chapterId && request.chapterId !== single.chapterId) {
    throw new AgentProblem(422, '选区与阅读章节不一致，请重新划选。')
  }
  const chapterEntry = chaptersById.get(single.chapterId)
  if (!chapterEntry) throw new AgentProblem(404, '在当前书组找不到这个章节。')
  const entry = blocksByKey.get(`${single.chapterId}\0${single.blockId}`)
  if (!entry) throw new AgentProblem(404, '在当前书组找不到选中的段落。')
  if (single.text.length > MAX_SELECTION_CHARS) {
    throw new AgentProblem(422, `单次选区不能超过 ${MAX_SELECTION_CHARS.toLocaleString('zh-CN')} 个字符。`)
  }
  if (!single.text.trim() || !validRange(entry.block.text, single.from, single.to, single.text)) {
    throw new AgentProblem(409, '选区与读本内容不一致，请重新划选。')
  }
  if (!options.allowStructuredRewrite && request.intent === 'rewrite' && entry.block.kind !== 'p') {
    throw new AgentProblem(422, '请选择同一正文段落内的文字进行改写。')
  }
  return {
    chapter: entry.chapter,
    block: entry.block,
    range: { parts: [single] },
    parts: [{ part: single, ...entry }],
  }
}

export function selectionSnapshot(selection: ValidatedSelection): string[] {
  return selection.parts.map(item => item.block.text)
}

export function selectionUnchanged(bundle: ReadingBundle, selection: ValidatedSelection, before: string[]): boolean {
  if (!selection.parts.length) return true
  if (selection.parts.length !== before.length) return false
  for (let i = 0; i < selection.parts.length; i++) {
    const part = selection.parts[i].part
    const chapter = bundle.group.chapters.find(ch => ch.id === part.chapterId)
    const block = chapter?.blocks.find(b => b.id === part.blockId)
    if (!block || block.text !== before[i]) return false
  }
  return true
}

export function rangeToReaderTargets(range?: PassageRange): NoteTarget[] {
  if (!range?.parts.length) return []
  return range.parts.map(part => ({
    kind: 'reader',
    chapterId: part.chapterId,
    blockId: part.blockId,
    from: part.from,
    to: part.to,
    text: part.text,
  }))
}

export function formatSelectionText(range?: PassageRange): string | undefined {
  if (!range?.parts.length) return undefined
  return range.parts.map(part => part.text).join('\n')
}

const CHART_PATTERNS = [
  /(?:表格|对比表|对照表|清单表|csv|流程图|关系图|思维导图|图谱|结构图|架构图|框架图|示意图|图表|画图|画一个|画一张|画张|绘制|作图|可视化|mermaid|公式|数学公式|方程|推导式|latex|katex|原页|插图|原图|扫描页|配图|图解|展示对象|画布|卡片视图)/iu,
  /\b(?:artifact|table|diagram|flowchart|graph|chart|formula|equation|image|illustration|mermaid|katex|markdown\s+card)\b/iu,
]

const WRITE_NOTE_PATTERNS = [
  /(?:记|写|存|保存|新增|新建|创建|添加|追加|补充|并入|整理|合并|修改|更新|覆盖|编辑|删除|移除|移入回收站|加标签|打标签)[^。！？\n]{0,14}(?:笔记|批注)/u,
  /(?:笔记|批注)[^。！？\n]{0,14}(?:保存|新建|新增|追加|补充|整理|合并|修改|更新|覆盖|编辑|删除|移除|回收站|加标签|打标签)/u,
  /(?:帮我|请)?记(?:下来|一下|录下来)|存(?:成|为)(?:一条)?笔记/u,
  /\b(?:create|save|append|organize|update|edit|delete|trash)\b[^\n]{0,20}\bnotes?\b/iu,
]

const WRITE_CONCEPT_PATTERNS = [
  /(?:补充|保存|新建|新增|创建|加入|存成|存为|记录|添加|建立)[^。！？\n]{0,12}(?:个人)?(?:词卡|概念卡|词条|术语卡|概念条目|概念)/u,
  /\b(?:save|create|add)\b[^\n]{0,20}\bconcept\b/iu,
]

const WRITE_PREFERENCE_PATTERNS = [
  /(?:记住|保存|设置|设为|加上|添加|修改|更新|改一下|停用|禁用|关闭|启用|删除|移除|清除|忘掉)[^。！？\n]{0,16}(?:偏好|习惯|回答要求|写作要求|规则)/u,
  /(?:以后|今后|之后|下次|每次)(?:都|请|尽量|回答|讲解|改写|输出|按|用)/u,
  /(?:全部书组|所有书组|全局)[^。！？\n]{0,14}(?:偏好|生效|适用|都|默认)/u,
  /\b(?:save|remember|manage|update|delete|disable|enable)\b[^\n]{0,20}\bpreferences?\b/iu,
]

const PREFERENCE_MANAGE_PATTERNS = [
  /(?:查看|列出|看看|修改|更新|改一下|停用|禁用|关闭|启用|删除|移除|清除|管理)[^。！？\n]{0,14}(?:偏好|习惯)/u,
  /\b(?:list|show|manage|edit|update|delete|disable|enable)\b[^\n]{0,20}\bpreferences?\b/iu,
]

const REWRITE_PATTERNS = [
  /(?:改写|重写|润色|精简|扩写|压缩|改得更|改顺|改通俗|改成|合写|合并(?:这|选中)?(?:几|两)?段|拆分(?:这|选中)?(?:一|几)?段|修改(?:这|选中)?(?:一|几|两)?段|替换(?:这|选中)?(?:一|几|两)?段|生成改写|预览改写)/u,
  /\b(?:rewrite|rephrase|paraphrase|revise\s+(?:this|these|the\s+selected))\b/iu,
]

const NAVIGATION_PATTERNS = [
  /(?:跳到|跳转|定位到|带我去看|翻到|转到|打开(?:模型设置|设置|委托|任务|笔记|搜索|图谱|备份|原著|原文|概念|词卡|章节|第|那)|去(?:设置|备份|委托|任务|搜索|图谱|笔记)|看(?:任务进度|编书进度|图谱|设置|备份))/u,
  /\b(?:open|navigate|jump\s+to|go\s+to)\b[^\n]{0,24}\b(?:settings|commission|tasks|notes|search|graph|backup|source|chapter|concept|page)\b/iu,
]

const COMBO_PATTERNS = [
  /(?:跨书|比较[^。！？\n]{0,12}(?:作者|两书|两部|各书|原著)|对比[^。！？\n]{0,12}(?:作者|原著|观点)|核验[^。！？\n]{0,10}原著|全书(?:检索|搜索|查证)|并(?:且)?(?:生成|画|做|整理|保存|记|改写|预览)|然后(?:再)?(?:生成|画|做|整理|保存|记|改写|预览)|顺便|同时(?:给出|生成|保存|记|改写))/u,
]

// A complete imperative only. Questions, negations and extra instructions must
// never trigger an automatic write based on a substring.
export function previousTableSave(question: string, intents: TurnIntentAnalysis) {
  const match = /^(?:请)?(?:帮我)?(?:把|将)(?:刚才|刚刚|上一轮|上次|上面)(?:的)?(?:对比表|对照表|表格)(?:保)?存(?:成|为)(?:一条)?(?:普通)?笔记(?:[，,]?(?:再|并|然后)?为[“「"]([^“”「」"\n]{1,60})[”」"](?:新建|创建|添加)(?:一张)?(?:补充|个人)?(?:概念卡|词卡))?[。！!]?$/u.exec(question)
  if (!match || !intents.allowedChanges.has('create_note') ||
      (match[1] && !intents.allowedChanges.has('save_concept'))) return
  return { title: match[1]?.trim() }
}

export function analyzeTurnIntents(
  request: Pick<AgentRequest, 'question' | 'intent' | 'range' | 'passage' | 'noteIds' | 'artifactIds'>,
): TurnIntentAnalysis {
  // Negative clauses describe actions to avoid, so they cannot authorize tools.
  const clauses = request.question.split(/[。！？；，、\n,!;]+/u)
    .filter(clause => !/(?:不要|别|不必|无需|不用|禁止|不能|不可以|是否|能否不|如何|怎么|什么是|为什么|\b(?:do not|don't|never|how to)\b)/iu.test(clause))
  const q = clauses.join('。')
  const hasSelection = Boolean(request.range?.parts.length || request.passage)
  const explicitNoteRead = requestsNoteLookup(request.question, request.noteIds?.length)
  const explicitCharts = CHART_PATTERNS.some(re => re.test(q))
  const allowedChanges = new Set<PersonalChange['kind']>()
  for (const clause of clauses) {
    if (WRITE_NOTE_PATTERNS.some(re => re.test(clause))) {
      if (/(?:追加|并入|补充到|\bappend\b)/iu.test(clause)) allowedChanges.add('append_note')
      else if (/(?:整理|合并|修改|更新|覆盖|编辑|删除|移除|回收站|标签|批量|(?:多|几|[两二三四五六七八九十]|[2-9]|[1-9]\d+)条|\b(?:edit|update|organize|delete|trash)\b)/iu.test(clause)) {
        allowedChanges.add('organize_notes')
      } else allowedChanges.add('create_note')
    }
    if (WRITE_CONCEPT_PATTERNS.some(re => re.test(clause))) allowedChanges.add('save_concept')
    if (WRITE_PREFERENCE_PATTERNS.some(re => re.test(clause))) {
      if (/(?:修改|更新|改一下|停用|禁用|关闭|启用|删除|移除|清除|忘掉|\b(?:manage|update|delete|disable|enable)\b)/iu.test(clause)) {
        allowedChanges.add('manage_preferences')
      } else allowedChanges.add('save_preference')
    }
  }
  const explicitWrite = allowedChanges.size > 0
  const globalPreference = /(?:全部书组|所有书组|每个书组|全局|\ball (?:book )?groups\b|\bglobally\b)/iu.test(q)
  const saveArtifactAsNote = explicitCharts && allowedChanges.has('create_note') &&
    /(?:并(?:且)?|然后(?:再)?|把(?:它|结果|图表|表格))[ ]*(?:保)?存(?:成|为)(?:一条)?(?:普通)?笔记/u.test(q)
  const explicitRewrite =
    request.intent === 'rewrite' ||
    (hasSelection && REWRITE_PATTERNS.some(re => re.test(q))) ||
    /(?:把|将)[^。！？\n]{0,18}(?:段落?|正文)[^。！？\n]{0,10}(?:改写|重写|合并|拆分)/u.test(q)
  const explicitPreferencesManage = PREFERENCE_MANAGE_PATTERNS.some(re => re.test(q))
  const explicitNavigation = NAVIGATION_PATTERNS.some(re => re.test(q))

  const isComplexCombo = Boolean(
    explicitRewrite ||
    explicitCharts ||
    explicitWrite ||
    explicitNoteRead ||
    (request.range && request.range.parts.length > 1) ||
    (request.noteIds && request.noteIds.length > 0) ||
    (request.artifactIds && request.artifactIds.length > 0) ||
    COMBO_PATTERNS.some(re => re.test(q)),
  )

  return {
    explicitNoteRead,
    explicitCharts,
    explicitWrite,
    explicitRewrite,
    explicitPreferencesManage,
    explicitNavigation,
    allowedChanges,
    globalPreference,
    saveArtifactAsNote,
    isComplexCombo,
  }
}
