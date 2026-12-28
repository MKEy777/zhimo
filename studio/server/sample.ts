import type { Citation, Concept, Paragraph, ReadingBundle, SourceDocument } from '../shared/types.js'

// Classical source passages with editorial punctuation. All commentary belongs to this example.
export function sampleBundle(): ReadingBundle {
  const sources: SourceDocument[] = [
    {
      id: 'learning-xunzi', title: '劝学（节选）', bookId: 'xun', blocks: [
        { text: '吾尝终日而思矣，不如须臾之所学也。吾尝跂而望矣，不如登高之博见也。', label: '《荀子》卷一 · 节选一' },
        { text: '登高而招，臂非加长也，而见者远。顺风而呼，声非加疾也，而闻者彰。' },
        { text: '假舆马者，非利足也，而致千里。假舟楫者，非能水也，而绝江河。君子生非异也，善假于物也。' },
        { text: '积土成山，风雨兴焉。积水成渊，蛟龙生焉。积善成德，而神明自得，圣心备焉。', label: '《荀子》卷一 · 节选二' },
        { text: '故不积跬步，无以至千里。不积小流，无以成江海。' }
      ]
    },
    {
      id: 'learning-han', title: '师说（节选）', bookId: 'han', blocks: [
        { text: '古之学者必有师。师者，所以传道受业解惑也。', label: '韩愈《师说》 · 节选一' },
        { text: '人非生而知之者，孰能无惑？惑而不从师，其为惑也，终不解矣。' },
        { text: '圣人无常师。孔子师郯子、苌弘、师襄、老聃。郯子之徒，其贤不及孔子。', label: '韩愈《师说》 · 节选二' },
        { text: '孔子曰：“三人行，则必有我师。”是故弟子不必不如师，师不必贤于弟子，闻道有先后，术业有专攻，如是而已。' }
      ]
    }
  ]
  const citations: Record<string, Citation> = {}
  function cite(id: string, source: number, block: number, quote: string, topic: string) {
    const doc = sources[source]
    const offset = doc.blocks[block].text.indexOf(quote)
    if (offset < 0) throw new Error('示例原文与引文不符')
    citations[id] = { id, bookId: doc.bookId, label: doc.title + ' · ' + topic, sourceId: doc.id, quote, block, offset }
  }
  cite('boat', 0, 2, '假舟楫者，非能水也，而绝江河。', '借船渡河')
  cite('help', 0, 2, '君子生非异也，善假于物也。', '善假于物')
  cite('steps', 0, 4, '故不积跬步，无以至千里。', '积跬步')
  cite('ask', 1, 0, '师者，所以传道受业解惑也。', '老师的职责')
  cite('teacher', 1, 3, '闻道有先后，术业有专攻', '术业有专攻')
  const concepts: Concept[] = [
    { id: 'use', title: '善假于物', aliases: [], bookId: 'xun',
      definition: '善于借助外物，做到单凭自己一时做不到的事。这里的“假”是借助的意思。',
      example: '坐船的人可以渡河，游泳的本领未必有长进。', citations: ['help', 'boat'],
      links: [{ type: '同样需要借助外力', to: 'solve' }] },
    { id: 'solve', title: '解惑', aliases: [], bookId: 'han',
      definition: '把学习中卡住的具体疑问讲明白。韩愈把它列为老师的职责之一。',
      example: '别人看了你的演算，指出你把每月的利率当成了每年的利率。', citations: ['ask'],
      links: [{ type: '请教的依据', to: 'specialist' }] },
    { id: 'specialist', title: '术业有专攻', aliases: [], bookId: 'han',
      definition: '人各有专门钻研的学问和技艺。一个人能在某件事上教你，和他在其他事上的水平可以分开看。',
      citations: ['teacher'], links: [] },
    { id: 'practice', title: '积跬步', aliases: [], bookId: 'xun',
      definition: '把小步积累起来，才能走到远处。跬，指迈出一脚。',
      citations: ['steps'], links: [{ type: '与借力相辅相成', to: 'use' }] }
  ]
  function p(id: string, text: string, refs: string[] = []): Paragraph {
    const terms = concepts.flatMap(concept => {
      const from = text.indexOf(concept.title)
      return from < 0 ? [] : [{ from, to: from + concept.title.length, ids: [concept.id] }]
    }).sort((a, b) => a.from - b.from)
    return { id, kind: 'p', text, terms, citations: refs }
  }
  return { sources, group: {
    id: 'learning', sample: true, title: '自学时，为什么还要请教别人？',
    description: '从荀子的渡船到韩愈的老师，看看自己练习和向人请教各能解决什么问题。',
    books: [{ id: 'xun', title: '劝学', author: '荀子' }, { id: 'han', title: '师说', author: '韩愈' }],
    citations, concepts,
    chapters: [
      { id: 'borrow', title: '靠自己，也可以借力', blocks: [
        p('opening', '你自学弹琴，卡在同一小节上。右手单独弹，旋律很顺。左手单独弹，节拍也稳。可两只手一合起来，总有一个音晚半拍。你已经从头练了二十遍。'),
        p('decision', '你可以再从头弹一遍，也可以把这一小节录下来，请一个会弹琴的朋友听听。要是选了后者，还算自学吗？'),
        p('boat', '荀子谈学习，举的一个例子是渡河。一个人上了船，过了河，他的游泳本领跟上船前一样。船改变了他能去的地方。', ['boat']),
        p('means', '荀子把这种能力称为“善假于物”。这里的“假”是借助的意思。想过河的人，得先看清手边有什么能用。', ['help']),
        p('record', '回到钢琴前。弹的时候，你一边看谱，一边忙着找琴键。录下来再听，双手空了，终于能专心听出哪一拍出了问题。录音就帮了这个忙。')
      ] },
      { id: 'teach', title: '该向谁请教？', blocks: [
        p('puzzle', '录音让你听出慢了半拍。可为什么偏偏是这一拍？朋友看你弹了一遍，指了指谱子上的休止符。这里该停的是右手，你却连左手也停了。'),
        p('role', '韩愈在《师说》开头写老师能做什么，其中一件事就是解惑。放在这次练琴里，朋友把“我总弹不好”变成了一个可以指给你看的动作。', ['ask']),
        p('junior', '假如这位朋友刚学琴半年，你已经学了两年，还值得向他请教吗？'),
        p('skill', '韩愈给出的理由是“术业有专攻”。谁更早弄懂眼前的难处，谁就能在这件事上教你。哪怕下一个小节，换成他来请教你。', ['teacher'])
      ] },
      { id: 'try', title: '请教之后，怎样知道自己学会了？', blocks: [
        p('alone', '朋友走了。你把琴谱翻回那一页，放慢速度。右手抬起时，左手继续走。第一次弹对了。隔天换一首有相同节奏的曲子，你还能弹对吗？'),
        p('steps', '荀子还讲过“积跬步”。远路是一步步走出来的。朋友能替你指出休止符，接下来两只手怎样配合，仍得靠你一遍遍试。', ['steps']),
        p('review', '把两篇文章放在一起，可以给自己定一个小办法。卡住时，先说清哪里出了错。找能看见这个错误的人，请他指出原因。再换一道相似的题，独立做一次。'),
        p('close', '下次你读到一句难懂的话，也可以试试。合上书，换个自己的例子讲给人听。你在哪一步说不下去，那里就有一个值得请教的问题。')
      ] }
    ]
  } }
}
