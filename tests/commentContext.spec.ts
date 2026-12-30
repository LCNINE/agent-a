import { test, expect } from '@playwright/test'
import { buildCommentContent, readOtherComments } from '../src/main/agent/common/commentContext'

const item = (author: string, text: string): string =>
  `<li><h3><span dir="auto"><a href="/${author}/">${author}</a></span></h3><span dir="auto">${text}</span><button><span dir="auto">답글 달기</span></button></li>`

test('캡션·본인·작성자·중복을 빼고 다른 댓글만 읽는다', async ({ page }) => {
  await page.setContent(`<div role="dialog"><ul>
    <li><h2><a href="/owner/">owner</a></h2><h1>캡션</h1></li>
    ${item('a', '넘 예뻐요')}${item('b', '넘 예뻐요')}${item('c', '대박')}
    ${item('Me', '내 댓글')}${item('owner', '감사합니다')}</ul></div>`)
  const comments = await readOtherComments(page.locator('[role="dialog"]'), ['me', 'owner'])
  expect(comments).toEqual(['넘 예뻐요', '대박'])
})

test('참고할 댓글이 없으면 캡션 그대로다', () => {
  expect(buildCommentContent('캡션', [], [])).toBe('캡션')
  const content = buildCommentContent('캡션', ['우리'], ['남'])
  expect(content).toContain('[최근 우리 댓글]\n- 우리')
  expect(content).toContain('[이 게시물의 다른 댓글]\n- 남')
})
