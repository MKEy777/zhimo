// Shelf text is classified locally. Book counts never select a mode.
// `question` is only the research theme plus supplementary demands, joined by
// ；. It is empty when the user named none. A chat utterance stays in the
// input itself. `ambiguous` means two modes are both requested, or two shelf
// actions are. The shelf then asks the user to choose instead of guessing.

export type ShelfIntentKind = 'commission' | 'chat' | 'settings' | 'tasks'
export type ShelfMode = 'light' | 'deep'

export interface ShelfIntent {
  kind: ShelfIntentKind
  mode?: ShelfMode
  question: string
  ambiguous?: boolean
}

export function parseShelfIntent(text: string): ShelfIntent {
  const normalized = text.normalize('NFKC').replace(/[^\S\n]+/g, ' ').trim()
  if (!normalized) return { kind: 'chat', question: '' }

  const clauses = normalized.split(/[。！？；\n，,;!?]+/u).map(part => part.trim()).filter(Boolean)
  const acc: Acc = {
    commission: false,
    settings: false,
    tasks: false,
    wanted: new Set<ShelfMode>(),
    rejected: new Set<ShelfMode>(),
    extras: [],
    replaceMode: false,
  }

  const details = new Set<string>()
  for (const clause of clauses) {
    const correction = stripCorrection(clause)
    const body = correction.cue ? correction.body : clause
    if (correction.cue) acc.replaceMode = true
    if (!body) continue

    if (!correction.cue && isNegated(body)) {
      const kept = applyNegation(body, acc)
      if (kept && !acc.extras.includes(kept)) acc.extras.push(kept)
      continue
    }

    const polite = stripPolite(body)
    // Keep 改成/改为 in view: the cue itself is what makes a bare 轻量 a mode.
    const modes = clauseModes(correction.cue ? clause : polite)
    if (modes.length) {
      if (acc.replaceMode) {
        acc.wanted = new Set(modes)
        for (const mode of modes) acc.rejected.delete(mode)
        acc.replaceMode = false
      } else {
        for (const mode of modes) {
          acc.wanted.add(mode)
          acc.rejected.delete(mode)
        }
      }
    }

    const commission = isCommissionClause(polite)
    if (commission) acc.commission = true
    if (isSettingsClause(polite)) acc.settings = true
    if (isTasksClause(polite)) acc.tasks = true

    const topic = extractTopic(polite)
    if (topic) acc.topic = topic
    const extra = extractExtra(polite, topic)
    if (extra) acc.extras.push(extra)
    // Preserve free-form directions outside the instruction, even without a known keyword.
    if (!commission && !topic && !extra && !modes.length && !isGreeting(polite) &&
      !isSettingsClause(polite) && !isTasksClause(polite) && !bookish(polite.replace(/^(?:我有|就)/u, ''))) {
      details.add(polite)
      acc.extras.push(polite)
    }
  }

  for (const mode of acc.rejected) acc.wanted.delete(mode)

  // A command wins so the shelf can ask for one action. A lone commission stays.
  let kind: ShelfIntentKind = 'chat'
  if (acc.commission) kind = 'commission'
  if (acc.tasks) kind = 'tasks'
  if (acc.settings) kind = 'settings'
  const theme = acc.topic ?? (acc.commission ? leadingTheme(clauses) : undefined)
  const question = assembleQuestion(theme, acc.extras.filter(detail =>
    !details.has(detail) || (acc.commission && !theme?.includes(detail))))
  if (kind === 'chat') return { kind, question }

  const actions = [acc.commission, acc.settings, acc.tasks].filter(Boolean).length
  const modeConflict = acc.wanted.size > 1
  const intent: ShelfIntent = { kind, question }
  if (acc.commission && acc.wanted.size === 1 && actions === 1) intent.mode = [...acc.wanted][0]
  if (modeConflict || actions > 1) intent.ambiguous = true
  return intent
}

interface Acc {
  commission: boolean
  settings: boolean
  tasks: boolean
  wanted: Set<ShelfMode>
  rejected: Set<ShelfMode>
  topic?: string
  extras: string[]
  replaceMode: boolean
}

function applyNegation(clause: string, acc: Acc): string | undefined {
  const bare = stripPolite(stripNegation(clause))
  const modes = clauseModes(bare)
  for (const mode of modes) {
    acc.wanted.delete(mode)
    acc.rejected.add(mode)
  }
  if (isCommissionClause(bare) && !isModeOnly(bare)) acc.commission = false
  if (isSettingsClause(bare)) acc.settings = false
  if (isTasksClause(bare)) acc.tasks = false
  const control = modes.length > 0 || isCommissionClause(bare) || isSettingsClause(bare) || isTasksClause(bare)
  if (!control && (isConstraint(clause) || acc.commission)) {
    const kept = clause.replace(/[。！？；，,\s]+$/u, '').trim()
    if (kept) return kept
  }
  const denied = extractTopic(bare) ?? cleanTopic(bare)
  if (denied && acc.topic === denied) acc.topic = undefined
}

function clauseModes(clause: string): ShelfMode[] {
  const found = new Set<ShelfMode>()
  if (/轻量模式|轻量研究|轻量报告|轻量版|轻量档|快速研究|先搭(?:一个|个)?认知地图/u.test(clause)) found.add('light')
  if (/重度模式|重度研究|重度精读|重度版|重度档|深度模式|深度研究|深度精读|深入精读|系统精读|系统啃透|精装读本/u.test(clause)) found.add('deep')
  // 还是/或者/改成 can pair a bare 轻量 with 重度. Bare 深度 inside a theme stays out.
  if (/(?:^|用|选择|改成|改为|换成|按|还是|或者|既要|也要|不要|别)轻量(?!化)/u.test(clause)) found.add('light')
  if (/(?:^|用|选择|改成|改为|换成|按|还是|或者|既要|也要|不要|别)(?:重度|深度)(?!化|学习)/u.test(clause)) found.add('deep')
  if (found.size) return [...found]
  if (/研究报告/u.test(clause)) found.add('light')
  return [...found]
}

function isCommissionClause(clause: string): boolean {
  const s = clause.trim()
  if (!s || /^(?:什么是|啥是|何谓|为什么|为啥)/u.test(s)) return false
  if (/(?:以后再|下次再|稍后|暂时不|先别)/u.test(s)) return false
  if (/^(?:用|使用|选择|按|采用)?(?:轻量|深度|重度)(?:模式|研究|精读)(?:$|围绕|关于|整理|编|写)/u.test(s)) return true
  if (/(?:整理成|编成|写成|做成|生成|蒸馏成|产出)(?:一[本份部个])?(?:综合|精装)?(?:读本|报告|书组)/u.test(s)) return true
  if (/编(?:写|纂)?(?:出|成)?(?:一[本份])?(?:综合|精装)?读本/u.test(s)) return true
  if (/(?:新建|发起|创建|开始)(?:一[个项])?(?:研究)?(?:委托|书组|蒸馏)/u.test(s)) return true
  if (/(?:写|做|出|来)一?[份本]?(?:轻量报告|研究报告|综合读本|精装读本|读本)/u.test(s)) return true
  if (/^(?:要|想要|想)?一?[份本]?(?:轻量报告|研究报告)$/u.test(s)) return true
  if (/(?:要|写|做|编|来|出).{0,6}(?:轻量报告|研究报告|精装读本)/u.test(s)) return true
  if (/(?:轻量报告|研究报告|精装读本)/u.test(s) && /(?:写|做|来|出|生成|编|整理|要一份|来一份)/u.test(s)) return true
  if (/(?:用|使用|选择|改成|改为).{0,8}(?:轻量|重度|深度)模式/u.test(s) && /(?:读本|报告|研究|编|整理|蒸馏|委托|围绕|主题|关于|搞懂)/u.test(s)) return true
  if (/系统啃透|先搭(?:一个|个)?认知地图/u.test(s) && /(?:书|读本|报告|研究|编)/u.test(s)) return true
  return false
}

function isSettingsClause(clause: string): boolean {
  const s = clause.trim()
  if (/^(?:连接|配置|设置|切换到|使用|检测)(?:一下)?\s*(?:本机\s*)?Codex$/iu.test(s)) return true
  if (/^(?:什么是|啥是|何谓|为什么|为啥)/u.test(s)) return false
  if (/(?:是什么|什么意思)(?:呀|呢|啊)?[？?]?$/u.test(s) && !/(?:打开|进入|前往|配置|填写)/u.test(s)) return false
  return /(?:打开|进入|前往|跳到|转到|带我去|去)(?:一下)?(?:模型)?设置|设置在哪|模型设置|(?:配置|填写|修改|设置)(?:一下)?\s*(?:模型|接口|密钥|API)|(?:模型|接口)密钥/iu.test(s)
}

function isTasksClause(clause: string): boolean {
  const s = clause.trim()
  if (/^(?:什么是|啥是|何谓|为什么|为啥)/u.test(s)) return false
  if (/(?:是什么|什么意思)(?:呀|呢|啊)?[？?]?$/u.test(s)) return false
  if (/(?:新建|发起|创建|开始)/u.test(s) && /(?:委托|任务|书组|蒸馏)/u.test(s)) return false
  if (/^当前任务(?:进度|状态|怎么样|如何)?$/u.test(s)) return true
  if (/(?:查看|看看|看下|看一下|打开|进入)(?:一下)?(?:当前|我的)?委托/u.test(s)) return true
  return /(?:查看|看看|看下|看一下|打开|进入|显示|查询)(?:一下)?(?:当前|我的|正在)?(?:研究|委托|蒸馏|编书)?(?:任务|进度)|任务(?:进度|状态|列表)|(?:研究|委托|编书|蒸馏)进度|(?:跑|做到|进行)到哪/u.test(s)
}

function extractTopic(clause: string): string | undefined {
  const patterns = [
    /围绕(?:着)?[「“"『]([^」”"』]{1,40})[」”"』]/u,
    /围绕(?:着)?([^，。；\n]{1,40}?)(?=\s*(?:编|写|做|整理|生成|出|来|的(?:读本|报告)|$))/u,
    /关于[「“"『]([^」”"』]{1,40})[」”"』]/u,
    /关于([^，。；\n]{1,40}?)(?=\s*(?:的(?:读本|报告|研究)|编|写|$))/u,
    /(?:主题|核心问题|核心|问题)(?:是|为|：|:)\s*[「“"『]?([^」”"』，。；\n]{1,40})/u,
    /以([^，。；\n]{1,30}?)(?:为|作为)(?:主题|核心|主线|问题)/u,
    /想(?:要)?(?:搞懂|弄懂|弄明白|理解|明白)([^，。；\n]{1,40})/u,
    /(?:把|将)([^，。；\n]{1,30}?)(?:整理|编|写|做)成/u,
  ]
  for (const pattern of patterns) {
    const hit = pattern.exec(clause)
    const topic = hit && cleanTopic(hit[1])
    if (topic) return topic
  }
}

function extractExtra(clause: string, topic?: string): string | undefined {
  if (!isConstraint(clause)) return undefined
  let extra = clause.replace(/^(?:补充要求|补充|另外|此外|顺便|还有|并且|同时|注意|要求)[：:\s]*/u, '').trim()
  extra = extra.replace(/[。！？；，,\s]+$/u, '').trim()
  if (!extra || extra === topic) return undefined
  if (topic && extra.includes(topic) && extra.replace(topic, '').replace(/[围绕关于主题是的编读本报告\s]/gu, '').length < 2) return undefined
  if (isCommissionClause(extra) && !/每|保留|例子|分歧|抹平|以后|今后|通俗|小结|偏好/.test(extra)) return undefined
  if (bookish(extra) || isModeOnly(extra)) return undefined
  return extra
}

function leadingTheme(clauses: string[]): string | undefined {
  const head: string[] = []
  for (const clause of clauses) {
    const bare = stripPolite(clause)
    if (isCommissionClause(bare) || isSettingsClause(bare) || isTasksClause(bare)) break
    if (isGreeting(clause) || stripCorrection(clause).cue) continue
    if (isConstraint(clause)) continue
    head.push(clause)
  }
  const joined = head.join('，').replace(/[？?]+$/u, '').trim()
  if (joined.length < 4 || bookish(joined)) return undefined
  if (!/什么|如何|为什么|为何|吗|何时|什么时候|哪儿|哪里|怎样|怎么/.test(joined)) return undefined
  return joined
}

function assembleQuestion(theme: string | undefined, extras: string[]): string {
  const parts: string[] = []
  if (theme) parts.push(theme)
  for (const extra of extras) {
    if (!parts.includes(extra) && extra !== theme) parts.push(extra)
  }
  return parts.join('；')
}

function cleanTopic(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let topic = raw.trim().replace(/^[：:\s]+/u, '').replace(/[」”"』]+$/u, '')
  if (/^[的是](?![什么否])/u.test(topic)) topic = topic.slice(1)
  topic = topic.replace(/(?:的读本|的报告|读本|报告|一下|来着|吧|呢|啊)$/u, '').trim()
  topic = topic.replace(/^(?:一个|一本|一份)/u, '').trim()
  if (topic.length < 2 || topic.length > 80) return undefined
  if (bookish(topic) || isModeOnly(topic) || /^(?:读本|报告|书组|委托|设置|任务|模式)$/u.test(topic)) return undefined
  return topic
}

function bookish(text: string): boolean {
  const compact = text.replace(/\s/g, '')
  if (/^(?:把|将|用|拿|对|基于)?(?:这|那|当前|已选|选中|拖入|拖进|上传|全部|所有|它们)?(?:几|些|两|一|\d+|[一二两三四五六七八九十百半多]+)?(?:本|部|套|册|卷)?(?:书|原著|经典|材料|书稿|文稿|著作)?$/u.test(compact)) return true
  if (/[《》「」]/.test(compact) && !/为什么|如何|什么|理论|问题/.test(compact)) return true
  return false
}

function isModeOnly(text: string): boolean {
  return /^(?:用|使用|选择|改成|改为|换成|按|采用)?(?:轻量|重度|深度)(?:模式|研究|报告|精读|版|档)?$/u.test(text.trim())
}

function isConstraint(clause: string): boolean {
  return /每[章节篇]|章末|节末|先给|先举|举例|例如|例子|通俗|保留|分歧|抹平|补充要求|补充[:：]|另外|此外|以后|今后|下次|字数|语气|小结|导读|偏好|习惯/u.test(clause)
}

function isNegated(clause: string): boolean {
  return /^(?:请|千万|绝对)?(?:先)?(?:不要|别再|别|勿|禁止|不用|不必|无需|甭)/u.test(clause.trim())
}

function stripNegation(clause: string): string {
  return clause.replace(/^(?:请|千万|绝对)?(?:先)?(?:不要|别再|别|勿|禁止|不用|不必|无需|甭)(?:再)?(?:给我|帮我|为我|去)?/u, '').trim()
}

function stripPolite(clause: string): string {
  return clause.replace(/^(?:(?:请|麻烦)(?:你)?|帮我|帮忙|给我|为我|我想请你|我想让你|能不能|可不可以|能否|能否请你)\s*/u, '').trim()
}

function stripCorrection(clause: string): { cue: boolean; body: string } {
  const body = clause.replace(/^(?:不对|错了|说错了|更正一下|纠正一下|更正|纠正|改正|改成|改为|换成)[：:\s]*/u, '').trim()
  return { cue: body !== clause.trim(), body }
}

function isGreeting(clause: string): boolean {
  return /^(?:你好|您好|嗨|hi|hello|在吗|谢谢|多谢|早上好|晚上好)[!！。\s]*$/iu.test(clause.trim())
}
