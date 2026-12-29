import assert from 'node:assert/strict'
import { test } from 'node:test'
import { requestsNoteLookup } from '../shared/note-intent.js'

test('普通笔记只对当前明确的查阅请求开放，单条附加不扩展范围', () => {
  for (const q of ['查一下我的笔记', '请搜索我的笔记。', '根据我之前写过的笔记回答', '检索关于学习的笔记', 'read my notes']) {
    assert.equal(requestsNoteLookup(q), true, q)
  }
  for (const q of ['怎么读笔记？', '不要查我的笔记', '帮我把图表存为普通笔记', '查原著后做一条笔记',
    '我的笔记标题怎么起？', '帮我写一篇读书笔记', '参考原文摘录', 'do not read my notes']) {
    assert.equal(requestsNoteLookup(q), false, q)
  }
  assert.equal(requestsNoteLookup('请看我的笔记', 1), false)
  assert.equal(requestsNoteLookup('请搜索其他笔记', 1), true)
})
