// Shared by the study workflow and portable first-use checks. No provider access.
export function lightReply(input, question) {
  if (input.candidates) return { passages: [{ candidate: 0, quote: input.candidates[0].quote }] }
  if (input.rows) return { issues: [] }
  if (input.subject) {
    const refs = input.passages.map(row => row.ref)
    return { paragraphs: [
      { kind: 'quote', refs: [refs[0]] },
      { kind: 'analysis', text: '试着复述问题，再用练习检查自己的理解。', refs },
    ] }
  }
  return { title: '学会提问', question,
    books: input.books.map(({ bookId }) => ({ bookId, role: '找出提问和练习的条件' })),
    sections: ['发现疑惑', '如何请教', '独立练习'].map(title => ({ title, question: '如何' + title + '？' })),
  }
}
