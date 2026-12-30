import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseShelfIntent, type ShelfIntent } from '../shared/shelf-intent.js'

function intent(text: string): ShelfIntent {
  return parseShelfIntent(text)
}

test('书架连接指令、单独指定方式和开放式补充要求', () => {
  assert.equal(intent('帮我配置本机 Codex').kind, 'settings')
  assert.equal(intent('配置 API 接口').kind, 'settings')
  assert.deepEqual(intent('用重度模式'), { kind: 'commission', mode: 'deep', question: '' })
  assert.deepEqual(intent('用轻量模式围绕深度学习写一份报告，引用原文'), {
    kind: 'commission', mode: 'light', question: '深度学习；引用原文',
  })
  assert.deepEqual(intent('围绕自由意志编一本读本，请重点比较三位作者的立场，不要按年代排序'), {
    kind: 'commission', question: '自由意志；重点比较三位作者的立场；不要按年代排序',
  })
})

test('重度委托抽出主题价值理论', () => {
  assert.deepEqual(intent('用重度模式围绕价值理论编一本读本'), {
    kind: 'commission',
    mode: 'deep',
    question: '价值理论',
  })
  assert.deepEqual(intent('用深度模式围绕价值理论编一本读本'), {
    kind: 'commission',
    mode: 'deep',
    question: '价值理论',
  })
})

test('无主题委托不猜测档位', () => {
  assert.deepEqual(intent('帮我把这几本书整理成一本读本'), {
    kind: 'commission',
    question: '',
  })
  assert.deepEqual(intent('请把这些书整理成一本读本'), {
    kind: 'commission',
    question: '',
  })
})

test('不能凭书目数量默认模式', () => {
  for (const text of [
    '把这2本书整理成一本读本',
    '把这4本书整理成一本读本',
    '把这5本书整理成一本读本',
    '把这10本经典整理成一本读本',
    '就一本书，整理成一本读本',
    '两三本书编一本读本',
    '我有八本书，帮我做成一本读本',
  ]) {
    assert.deepEqual(intent(text), { kind: 'commission', question: '' }, text)
  }
  assert.deepEqual(intent('这2本书用重度模式编一本读本'), {
    kind: 'commission', mode: 'deep', question: '',
  })
  assert.deepEqual(intent('这10本书写一份轻量报告'), {
    kind: 'commission', mode: 'light', question: '',
  })
  assert.deepEqual(intent('围绕为什么是五本书而不是十本书编一本读本'), {
    kind: 'commission',
    question: '为什么是五本书而不是十本书',
  })
})

test('轻量报告与显式档位', () => {
  assert.deepEqual(intent('写一份轻量报告'), {
    kind: 'commission', mode: 'light', question: '',
  })
  assert.deepEqual(intent('围绕价值理论写一份轻量报告'), {
    kind: 'commission', mode: 'light', question: '价值理论',
  })
  assert.deepEqual(intent('写一份研究报告'), {
    kind: 'commission', mode: 'light', question: '',
  })
  assert.deepEqual(intent('用重度模式写一份研究报告，主题是价值理论'), {
    kind: 'commission', mode: 'deep', question: '价值理论',
  })
  assert.deepEqual(intent('编一本读本'), {
    kind: 'commission', question: '',
  })
})

test('否定取消对应动作，写作限制仍保留', () => {
  for (const text of ['不要编读本', '别把这几本书整理成读本', '先不要蒸馏', '不用写报告']) {
    assert.equal(intent(text).kind, 'chat', text)
  }
  assert.equal(intent('不要打开设置').kind, 'chat')
  assert.equal(intent('别看任务进度').kind, 'chat')
  assert.deepEqual(intent('把这几本书整理成一本读本，不要用重度模式'), {
    kind: 'commission', question: '',
  })
  assert.deepEqual(intent('不要轻量，用重度模式围绕价值理论编一本读本'), {
    kind: 'commission', mode: 'deep', question: '价值理论',
  })
  assert.deepEqual(intent('帮我把这几本书整理成一本读本，保留作者之间的分歧，不要强行抹平'), {
    kind: 'commission',
    question: '保留作者之间的分歧；不要强行抹平',
  })
})

test('纠正以后面的档位和主题为准', () => {
  assert.deepEqual(intent('用重度模式围绕价值理论编一本读本，不对，改成轻量'), {
    kind: 'commission', mode: 'light', question: '价值理论',
  })
  assert.deepEqual(intent('围绕价值理论编一本读本。更正：主题是剩余价值'), {
    kind: 'commission', question: '剩余价值',
  })
  assert.deepEqual(intent('写一份轻量报告。说错了，要用重度模式编一本读本，围绕价值理论'), {
    kind: 'commission', mode: 'deep', question: '价值理论',
  })
  assert.equal(intent('别编读本了，我只是想问问价值理论是什么').kind, 'chat')
})

test('档位冲突留待澄清，说清后不再冲突', () => {
  assert.deepEqual(intent('用轻量模式还是重度模式，围绕价值理论编一本读本'), {
    kind: 'commission',
    question: '价值理论',
    ambiguous: true,
  })
  assert.deepEqual(intent('既要轻量报告，也要精装读本'), {
    kind: 'commission',
    question: '',
    ambiguous: true,
  })
  assert.deepEqual(intent('用轻量还是重度编一本读本，改成轻量报告'), {
    kind: 'commission', mode: 'light', question: '',
  })
  assert.equal(intent('轻量好还是重度好？').kind, 'chat')
  assert.equal(intent('轻量好还是重度好？').ambiguous, undefined)
})

test('补充要求附在主题之后，单独的偏好仍是聊天', () => {
  assert.deepEqual(intent('用重度模式围绕价值理论编一本读本，每章先给一个通俗例子'), {
    kind: 'commission',
    mode: 'deep',
    question: '价值理论；每章先给一个通俗例子',
  })
  assert.deepEqual(intent('围绕价值理论编一本读本。补充要求：章末写小结'), {
    kind: 'commission',
    question: '价值理论；章末写小结',
  })
  assert.deepEqual(intent('以后解释概念先给一个通俗例子'), {
    kind: 'chat',
    question: '以后解释概念先给一个通俗例子',
  })
})

test('设置与任务查看，普通聊天不误伤', () => {
  assert.deepEqual(intent('打开设置'), { kind: 'settings', question: '' })
  assert.deepEqual(intent('配置一下模型密钥'), { kind: 'settings', question: '' })
  assert.deepEqual(intent('设置在哪里'), { kind: 'settings', question: '' })
  assert.equal(intent('什么是模型设置').kind, 'chat')
  assert.deepEqual(intent('看看当前任务进度'), { kind: 'tasks', question: '' })
  assert.deepEqual(intent('查看委托'), { kind: 'tasks', question: '' })
  assert.deepEqual(intent('研究进度怎么样'), { kind: 'tasks', question: '' })
  assert.deepEqual(intent('委托跑到哪了'), { kind: 'tasks', question: '' })
  assert.equal(intent('什么是任务进度').kind, 'chat')
  assert.deepEqual(intent('新建一个委托，把这几本书编成读本'), {
    kind: 'commission', question: '',
  })
  assert.deepEqual(intent('我想搞懂价值理论，把这几本书编成一本读本'), {
    kind: 'commission', question: '价值理论',
  })
  for (const text of ['你好', '价值理论是什么', '这几本书讲了什么', '帮我解释一下剩余价值', '谢谢']) {
    const parsed = intent(text)
    assert.equal(parsed.kind, 'chat', text)
    assert.equal(parsed.mode, undefined, text)
    assert.equal(parsed.question, '', text)
  }
  assert.deepEqual(intent('   '), { kind: 'chat', question: '' })
  assert.deepEqual(intent(''), { kind: 'chat', question: '' })
})

test('两个操作同时出现时停下来澄清', () => {
  assert.deepEqual(intent('打开设置，用重度模式围绕价值理论编一本读本'), {
    kind: 'settings',
    question: '价值理论',
    ambiguous: true,
  })
  assert.deepEqual(intent('查看委托，打开设置'), {
    kind: 'settings',
    question: '',
    ambiguous: true,
  })
})

test('问题句可以成为无档位委托的主题', () => {
  assert.deepEqual(
    intent('自学时，什么时候该借助外物，什么时候该请教老师？用这两本书编一本读本'),
    {
      kind: 'commission',
      question: '自学时，什么时候该借助外物，什么时候该请教老师',
    },
  )
})
