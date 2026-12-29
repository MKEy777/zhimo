// Restrict lookups to explicit requests about existing notes. Saving a new one
// does not authorize reading the rest of the notebook.
const requests = [
  /(?:查找|查阅|查询|查|检索|搜索|搜|找出|找|翻|查看|看|读取|读|回顾|结合|对照|参考|基于|根据|列出|汇总|总结|梳理|整理|合并|追加到?|补充到|修改|更新|覆盖|编辑|删除|移除|回收|定位|打开)(?:一下|一遍|看)?(?:我|之前|以前|已有|原有|那条|这条|这些|全部|所有|普通|其他|本组|书组|相关|写过|写|记过|记|关于|中|的|\s){0,16}(?:笔记|批注)/u,
  /(?:查找|搜索|检索|找出|翻看|查看|整理|汇总|回顾|追加到|补充到)(?:我|本组|书组|已有|以前|之前|关于|与)(?:(?![写新存做]).){1,30}(?:笔记|批注)/u,
  /(?:我|之前|以前)(?:记过|写过|留过|做过)[^。！？\n]{0,12}(?:什么|哪些)(?:笔记|批注)/u,
  /(?:我的|之前的|以前的|那条|已有的?|这些)(?:笔记|批注)(?:里|中|写了什么|记了什么|有哪些|有什么)/u,
  /\b(?:search|find|read|check|review|append to|edit|organize|list|show|delete|trash|update)\b(?:(?!\b(?:write|new|save|create)\b).){0,30}\bnotes?\b/iu,
]

export function requestsNoteLookup(question: string, attachedCount = 0): boolean {
  return question.split(/[。！？；，、\n,!;]+/u).some(clause => {
    if (/(?:不|别|禁止|无需|拒绝|避免|切勿|请勿|是否|如何|怎么|为什么|什么是|\b(?:not|don't|never|avoid|how to)\b)/iu.test(clause)) return false
    if (attachedCount && !/(?:其他|所有|全部|组内|书组|本组|相关|\b(?:other|all|group)\b)/iu.test(clause)) return false
    return requests.some(pattern => pattern.test(clause))
  })
}
