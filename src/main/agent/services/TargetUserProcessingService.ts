import { Locator, Page } from 'playwright-core'
import { AgentConfig, TargetUser } from '../../..'
import { checkedAction } from '../common/checkedAction'
import { randomSleep, skipWaitSeconds, wait } from '../common/timeUtils'

interface TargetUserProcessingOptions {
  likeEnabled: boolean
  commentEnabled: boolean
  postsPerUser: number
  tryFollowOnVisit?: boolean  // 프로필 방문 시 팔로우 시도 (수집 유저 활동용)
  skipOldPostsMonths?: number  // 0 = 비활성화, N = N개월 이상 지난 게시물 스킵
  onLike?: (username: string, postIndex: number) => Promise<void>
  onComment?: (username: string, postIndex: number, imageBase64: string, content: string) => Promise<string | null>
  onUserStatusUpdate?: (username: string, status: TargetUser['status'], error?: string) => void
  onLog?: (action: string, details?: string, success?: boolean) => void
  checkCommentHistory?: (postUrl: string) => Promise<boolean>  // Supabase 기록 체크 (async)
  saveCommentHistory?: (postUrl: string, author: string) => Promise<void>  // Supabase 기록 저장 (async)
}

export class TargetUserProcessingService {
  private page: Page
  private config: AgentConfig
  private options: TargetUserProcessingOptions
  private shouldStop: boolean = false
  // 현재 유저에게 실제 활동을 시도했는지 (건너뛴 유저는 짧게 대기)
  private userTouched: boolean = false

  constructor(
    page: Page,
    config: AgentConfig,
    options: TargetUserProcessingOptions
  ) {
    this.page = page
    this.config = config
    this.options = options
  }

  stop() {
    this.shouldStop = true
  }

  private log(action: string, details?: string, success?: boolean) {
    if (this.options.onLog) {
      this.options.onLog(action, details, success)
    }
    console.log(`[TargetUserProcessingService] ${action}${details ? `: ${details}` : ''}`)
  }

  async processTargetUsers(users: TargetUser[]): Promise<void> {
    const pendingUsers = users.filter(u => u.status === 'pending')
    this.log('타겟 유저 처리 시작', `${pendingUsers.length}명 대기 중`)

    for (const user of pendingUsers) {
      if (this.shouldStop) {
        this.log('작업 중지됨')
        break
      }

      this.userTouched = false

      try {
        this.options.onUserStatusUpdate?.(user.username, 'processing')
        await this.processUser(user.username)
        this.options.onUserStatusUpdate?.(user.username, 'completed')
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        this.log('유저 처리 실패', `${user.username}: ${errorMessage}`, false)
        this.options.onUserStatusUpdate?.(user.username, 'failed', errorMessage)
      }

      // 유저 간 대기
      if (!this.shouldStop) {
        const waitSeconds = this.config.workIntervalSeconds || 60

        if (this.userTouched) {
          await this.waitFor('유저 간 대기', waitSeconds)
        } else {
          await this.waitFor('건너뛴 유저 - 짧은 대기', skipWaitSeconds(120, 240, waitSeconds))
        }
      }
    }

    this.log('타겟 유저 처리 완료')
  }

  private async waitFor(reason: string, seconds: number): Promise<void> {
    this.log(reason, `${seconds}초`)
    await wait(seconds * 1000)
  }

  private async processUser(username: string): Promise<void> {
    this.log('프로필 방문', username)

    // 프로필 페이지 방문 (흰색 화면일 경우 최대 30초 대기)
    const profileUrl = `https://www.instagram.com/${username}/`
    await this.page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })

    // 프로필 로드 대기 (최대 30초)
    let profileLoaded = await this.waitForProfileLoad()

    // 30초 후에도 안 뜨면 1회만 새로고침 시도
    if (!profileLoaded) {
      this.log('새로고침 시도', '30초 대기 후에도 로드 안됨')
      await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
      profileLoaded = await this.waitForProfileLoad()
    }

    if (!profileLoaded) {
      this.userTouched = true
      throw new Error('프로필 페이지 로드 실패')
    }

    await randomSleep(3000, 0.5) // 3-5초 랜덤 대기

    // 팔로우 시도 (옵션 활성화 시)
    if (this.options.tryFollowOnVisit) {
      this.userTouched = true
      await this.tryFollowUser(username)
    }

    // 계정 상태 확인
    const accountStatus = await this.checkAccountStatus()
    if (accountStatus !== 'accessible') {
      throw new Error(accountStatus === 'private' ? '비공개 계정입니다' : '존재하지 않는 계정입니다')
    }

    // 게시물 링크 가져오기
    let postLinks = await this.getPostLinks()
    if (postLinks.length === 0) {
      this.log('게시물 없음', username)
      return
    }

    this.log('게시물 발견', `${username}: ${postLinks.length}개`)

    let processedCount = 0
    const postsToProcess = this.options.postsPerUser
    let currentIndex = 0
    let scrollAttempts = 0
    const maxScrollAttempts = 5 // 최대 스크롤 시도 횟수

    while (processedCount < postsToProcess && !this.shouldStop) {
      // 현재 목록 다 확인했으면 스크롤해서 더 로드
      if (currentIndex >= postLinks.length) {
        if (scrollAttempts >= maxScrollAttempts) {
          this.log('스크롤 최대 시도 도달', `${scrollAttempts}회`)
          break
        }

        const prevCount = postLinks.length
        await this.scrollForMorePosts()
        scrollAttempts++

        // 새로운 게시물 목록 가져오기
        postLinks = await this.getPostLinks()

        if (postLinks.length <= prevCount) {
          this.log('더 이상 게시물 없음', `${postLinks.length}개에서 멈춤`)
          break
        }

        this.log('스크롤로 게시물 추가 로드', `${prevCount} → ${postLinks.length}개`)
      }

      try {
        // 현재 인덱스의 게시물 처리
        const currentPostLinks = await this.getPostLinks()
        if (currentIndex >= currentPostLinks.length) {
          this.log('게시물 인덱스 초과', `${currentIndex}/${currentPostLinks.length}`)
          break
        }

        const result = await this.processPost(currentPostLinks[currentIndex], username, currentIndex)

        // 첫 번째 게시물이 오래되어 유저 전체 스킵
        if (result === 'user_too_old') {
          break
        }

        if (result !== 'skipped') this.userTouched = true

        if (result === true) {
          processedCount++
          this.log('게시물 처리 완료', `${username}: ${processedCount}/${postsToProcess}`)
        }

        currentIndex++

        // 게시물 간 대기 - 설정된 postIntervalSeconds 사용
        if (processedCount < postsToProcess && !this.shouldStop) {
          const waitSeconds = this.config.postIntervalSeconds || 60

          if (result === 'skipped') {
            await this.waitFor('건너뛴 게시물 - 짧은 대기', skipWaitSeconds(30, 60, waitSeconds))
          } else {
            await this.waitFor('게시물 간 대기', waitSeconds)
          }
        }
      } catch (error) {
        this.log('게시물 처리 실패', `${username} 게시물 ${currentIndex + 1}: ${error instanceof Error ? error.message : String(error)}`, false)
        currentIndex++
      }
    }

    this.log('유저 처리 완료', `${username}: ${processedCount}개 처리됨`)
  }

/**
   * 프로필 페이지 로드 대기 (흰색 화면일 경우 더 기다림)
   * 최대 30초까지 대기
   */
  private async waitForProfileLoad(): Promise<boolean> {
    const maxWaitTime = 30000 // 최대 30초
    const checkInterval = 3000 // 3초마다 확인
    let waited = 0

    while (waited < maxWaitTime) {
      await this.page.waitForTimeout(checkInterval)
      waited += checkInterval

      try {
        // body 내용 길이 확인 (흰색 화면은 body가 거의 비어있음)
        const bodyContent = await this.page.evaluate(() => {
          return document.body?.innerText?.length || 0
        })

        if (bodyContent >= 100) {
          // 충분한 콘텐츠가 로드됨
          this.log('프로필 로드 완료', `${waited / 1000}초 후`)
          return true
        }

        this.log('로드 대기 중', `${waited / 1000}초 / body ${bodyContent}자`)

        // 에러 텍스트 체크
        const pageText = await this.page.evaluate(() => document.body?.innerText || '')
        if (pageText.includes('오류가 발생했습니다') ||
            pageText.includes('Something went wrong')) {
          this.log('에러 페이지 감지')
          return false
        }
      } catch {
        // 에러 시 계속 대기
      }
    }

    this.log('프로필 로드 타임아웃', '30초 초과')
    return false
  }

  /**
   * 프로필 페이지에서 팔로우 시도
   */
  private async tryFollowUser(username: string): Promise<boolean> {
    try {
      // 팔로우 버튼 찾기 (header 영역에서)
      const followButton = this.page
        .locator('header button, header div[role="button"]')
        .filter({ hasText: /^팔로우$/i })
        .first()

      if (await followButton.isVisible({ timeout: 2000 }).catch(() => false)) {
        await followButton.click()
        await this.page.waitForTimeout(1500)
        this.log('팔로우 성공', username, true)
        return true
      }

      // 이미 팔로잉인 경우 로그만
      const followingButton = this.page
        .locator('header button, header div[role="button"]')
        .filter({ hasText: /^(팔로잉|Following|요청됨|Requested)$/i })
        .first()

      if (await followingButton.isVisible({ timeout: 1000 }).catch(() => false)) {
        this.log('이미 팔로우 중', username)
      }
      return false
    } catch {
      return false
    }
  }

  private async scrollForMorePosts(): Promise<void> {
    this.log('스크롤하여 게시물 더 로드 중...')

    // 페이지 하단으로 스크롤
    await this.page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight)
    })

    // 로딩 대기
    await this.page.waitForTimeout(2000)

    // 조금 위로 스크롤 (인스타그램이 더 로드하도록)
    await this.page.evaluate(() => {
      window.scrollBy(0, -200)
    })

    await this.page.waitForTimeout(1000)
  }

  private async checkAccountStatus(): Promise<'accessible' | 'private' | 'not_found'> {
    try {
      await this.page.waitForTimeout(1000)

      // 존재하지 않는 페이지 확인
      const notFoundText = await this.page.getByText(/페이지를 사용할 수 없습니다|Sorry, this page isn't available/i).isVisible()
      if (notFoundText) {
        return 'not_found'
      }

      // 비공개 계정 확인
      const privateText = await this.page.getByText(/비공개 계정|This account is private/i).isVisible()
      if (privateText) {
        return 'private'
      }

      return 'accessible'
    } catch {
      return 'accessible'
    }
  }

  private async getPostLinks(): Promise<Locator[]> {
    try {
      // 페이지 로드 대기 (DOM이 렌더링될 시간)
      await this.page.waitForTimeout(2000)

      // 프로필 게시물 그리드 로드 대기 - /p/ (게시물)와 /reel/ (릴스) 모두 포함
      // role="link" 속성이 있는 것을 우선 사용 (인스타그램 최신 구조)
      const selectors = [
        'a[href*="/p/"][role="link"], a[href*="/reel/"][role="link"]',
        'div._ac7v a[href*="/p/"], div._ac7v a[href*="/reel/"]',
        'main article a[href*="/p/"], main article a[href*="/reel/"]',
        'main section a[href*="/p/"], main section a[href*="/reel/"]',
        'article div a[href*="/p/"], article div a[href*="/reel/"]'
      ]

      let postLocators: Locator[] = []

      for (const selector of selectors) {
        try {
          await this.page.waitForSelector(selector, { timeout: 5000 })
          postLocators = await this.page.locator(selector).all()
          if (postLocators.length > 0) {
            this.log('게시물 선택자 사용', `${selector} - ${postLocators.length}개 발견`)
            break
          }
        } catch {
          continue
        }
      }

      return postLocators
    } catch {
      return []
    }
  }

  private async processPost(postLocator: Locator, username: string, postIndex: number): Promise<boolean | 'skipped' | 'user_too_old'> {
    this.log('게시물 클릭 시도', `${username} 게시물 ${postIndex + 1}`)

    // 게시물 요소로 스크롤
    try {
      await postLocator.scrollIntoViewIfNeeded()
      await this.page.waitForTimeout(500)
    } catch (e) {
      this.log('스크롤 실패', `${username} 게시물 ${postIndex + 1}`)
    }

    // 게시물 URL 먼저 획득 (클릭 전 href 추출)
    let postUrl: string | null = null
    try {
      postUrl = await postLocator.getAttribute('href')
      if (postUrl && !postUrl.startsWith('http')) {
        postUrl = `https://www.instagram.com${postUrl}`
      }
    } catch {
      // href 획득 실패 시 클릭 후 URL 확인
    }

    // Supabase 기록에서 중복 체크 (URL이 있는 경우)
    if (postUrl && this.options.checkCommentHistory) {
      if (await this.options.checkCommentHistory(postUrl)) {
        this.log('이미 댓글 작성한 게시물 (Supabase 기록)', `${username} 게시물 ${postIndex + 1} - 건너뜀`)
        return 'skipped'
      }
    }

    // 게시물 클릭하여 모달 열기
    try {
      await postLocator.click({ force: true })
    } catch (e) {
      this.log('게시물 클릭 실패', `${username} 게시물 ${postIndex + 1}: ${e}`, false)
      return false
    }

    await this.page.waitForTimeout(2500)

    // 클릭 후 URL 재확인 (href에서 못 얻었을 경우)
    if (!postUrl) {
      postUrl = this.page.url()
    }

    // 모달 확인 - 여러 선택자 시도
    let dialog: Locator | null = null
    const dialogSelectors = [
      '[role="dialog"]',
      'div[style*="display: flex"] article',
      'div._aatb'
    ]

    for (const selector of dialogSelectors) {
      const loc = this.page.locator(selector).first()
      if (await loc.isVisible().catch(() => false)) {
        dialog = loc
        break
      }
    }

    if (!dialog) {
      this.log('게시물 모달 열기 실패', `${username} 게시물 ${postIndex + 1}`, false)
      await this.page.keyboard.press('Escape')
      return false
    }

    // 오래된 게시물 스킵 체크 (옵션이 활성화된 경우)
    if (this.options.skipOldPostsMonths && this.options.skipOldPostsMonths > 0) {
      this.log('오래된 게시물 체크', `${this.options.skipOldPostsMonths}개월 이상 스킵 설정됨`)
      const postDate = await this.getPostDate(dialog)
      if (postDate) {
        const now = new Date()
        const monthsDiff = (now.getFullYear() - postDate.getFullYear()) * 12
                         + (now.getMonth() - postDate.getMonth())
        this.log('날짜 비교', `게시물: ${postDate.toLocaleDateString()}, 현재: ${now.toLocaleDateString()}, 차이: ${monthsDiff}개월`)

        if (this.isPostTooOld(postDate, this.options.skipOldPostsMonths)) {
          this.log('오래된 게시물 발견', `${this.options.skipOldPostsMonths}개월 이상 지남 (${postDate.toLocaleDateString()})`)
          await this.closePostModal()
          this.log('유저 전체 스킵', `오래된 게시물 발견으로 해당 유저 스킵`)
          return 'user_too_old'
        }
      } else {
        this.log('날짜 체크 불가', '게시물 날짜를 찾을 수 없어 스킵하지 않음')
      }
    }

    let didSomething = false
    // 댓글 성공 여부 추적 (기록 저장용)
    let commentSuccess = false

    try {
      // 이미 좋아요 했는지 확인
      const alreadyLiked = await this.checkAlreadyLiked(dialog)

      // 이미 댓글 작성했는지 확인 (UI 체크)
      const alreadyCommented = await this.checkAlreadyCommented(dialog)

      // 좋아요 필요 여부
      const needLike = this.options.likeEnabled && !alreadyLiked
      // 댓글 필요 여부
      const needComment = this.options.commentEnabled && this.options.onComment && !alreadyCommented

      this.log('게시물 상태 확인', `좋아요: ${alreadyLiked ? '완료' : '필요'}, 댓글: ${alreadyCommented ? '완료' : '필요'}`)

      // 이미 모든 작업 완료된 경우 - 이 게시물 건너뛰기
      if (!needLike && !needComment) {
        this.log('이미 처리된 게시물 - 건너뜀', `${username} 게시물 ${postIndex + 1}`)
        return 'skipped' // 처리하지 않음 → 다음 게시물로
      }

      // 좋아요 처리 (아직 안 했으면)
      if (needLike) {
        const likeSuccess = await this.handleLike(dialog, username, postIndex)
        if (likeSuccess) didSomething = true
      }

      // 댓글 처리 (아직 안 했으면)
      if (needComment) {
        commentSuccess = await this.handleComment(dialog, username, postIndex)
        if (commentSuccess) didSomething = true
      }

    } finally {
      // 댓글 성공 시 Supabase에 기록 저장
      if (commentSuccess && postUrl && this.options.saveCommentHistory) {
        await this.options.saveCommentHistory(postUrl, username)
        this.log('댓글 기록 저장 (Supabase)', `${username} - ${postUrl}`)
      }

      // 모달 닫기
      await this.closeModal()
      await this.page.waitForTimeout(1000)
    }

    // 기록을 저장한 뒤에 대기해야 대기 중 앱을 꺼도 기록이 남는다
    if (commentSuccess) {
      await this.waitFor('댓글 후 대기', this.config.postIntervalSeconds || 60)
    }

    return didSomething // 실제로 작업한 경우만 true
  }

  private async checkAlreadyLiked(dialog: Locator): Promise<boolean> {
    try {
      // "좋아요 취소" 버튼이 있으면 이미 좋아요 한 것
      const unlikeButton = dialog.locator('[aria-label="좋아요 취소"], [aria-label="Unlike"]').first()
      return await unlikeButton.isVisible().catch(() => false)
    } catch {
      return false
    }
  }

  private async checkAlreadyCommented(dialog: Locator): Promise<boolean> {
    try {
      const myUsername = this.config.credentials.username
      // 댓글 목록에서 내 username 찾기
      const comments = dialog.locator('ul li span a, h3 a, div._a9zr a')
      const allCommentAuthors = await comments.allTextContents()
      return allCommentAuthors.some(author => author.toLowerCase() === myUsername.toLowerCase())
    } catch {
      return false
    }
  }

  private async handleLike(dialog: Locator, username: string, postIndex: number): Promise<boolean> {
    // 좋아요 버튼 찾기 - 여러 선택자 시도
    const likeSelectors = [
      '[aria-label="좋아요"]',
      '[aria-label="Like"]',
      'svg[aria-label="좋아요"]',
      'svg[aria-label="Like"]'
    ]

    let likeButton: Locator | null = null
    for (const selector of likeSelectors) {
      const loc = dialog.locator(selector).first()
      if (await loc.isVisible().catch(() => false)) {
        likeButton = loc
        break
      }
    }

    if (!likeButton) {
      // 페이지 전체에서 찾기
      for (const selector of likeSelectors) {
        const loc = this.page.locator(selector).first()
        if (await loc.isVisible().catch(() => false)) {
          likeButton = loc
          break
        }
      }
    }

    if (!likeButton) {
      this.log('좋아요 버튼을 찾을 수 없음', `${username} 게시물 ${postIndex + 1}`)
      return false
    }

    const likeResult = await checkedAction(
      likeButton,
      this.page,
      '좋아요',
      async (locator: Locator) => {
        await locator.evaluate((el) => {
          const clickable = el.closest('[role="button"], button') || el
          clickable.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        })
      }
    )

    if (likeResult) {
      this.log('좋아요 성공', `${username} 게시물 ${postIndex + 1}`, true)
      if (this.options.onLike) {
        await this.options.onLike(username, postIndex)
      }
      // 좋아요 후 대기 - 댓글이 비활성화된 경우에만 설정값 사용
      // 댓글이 활성화된 경우 댓글 후에 대기하므로 여기서는 짧게 대기
      if (!this.options.commentEnabled) {
        const waitSeconds = this.config.postIntervalSeconds || 60
        this.log('좋아요 후 대기', `${waitSeconds}초`)
        await new Promise(resolve => setTimeout(resolve, waitSeconds * 1000))
      } else {
        // 댓글 전 짧은 대기 (2-4초)
        const shortWait = Math.floor(Math.random() * 3) + 2
        await new Promise(resolve => setTimeout(resolve, shortWait * 1000))
      }
      return true
    } else {
      this.log('좋아요 실패', `${username} 게시물 ${postIndex + 1}`)
      return false
    }
  }

  /**
   * 댓글이 올라갔는지 최대 10초 확인 (댓글 목록에 보이거나 입력창이 비워지면 성공)
   */
  private async waitForCommentPosted(
    dialog: Locator,
    commentTextarea: Locator,
    comment: string
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.page.waitForTimeout(2000)

      const visibleInList = await dialog
        .evaluate(
          (el, text) =>
            Array.from(el.querySelectorAll('span, div')).some(
              (node) =>
                !node.closest('[contenteditable="true"], textarea, form') &&
                !node.querySelector('[contenteditable="true"], textarea') &&
                node.textContent?.trim() === text
            ),
          comment.trim(),
          { timeout: 1000 }
        )
        .catch(() => false)

      if (visibleInList) return true

      const remaining =
        (await commentTextarea.textContent({ timeout: 1000 }).catch(() => '')) ||
        (await commentTextarea.inputValue({ timeout: 1000 }).catch(() => '')) ||
        ''

      if (remaining.trim() === '' || remaining.length < comment.length * 0.5) return true
    }

    return false
  }

  private async handleComment(dialog: Locator, username: string, postIndex: number): Promise<boolean> {
    try {
      // 댓글 입력 영역 찾기 - 여러 선택자 시도
      const textareaSelectors = [
        '[role="textbox"][contenteditable="true"]',
        'textarea[aria-label*="댓글" i]',
        'textarea[aria-label*="comment" i]',
        'textarea[placeholder*="댓글" i]',
        'textarea[placeholder*="comment" i]'
      ]

      let commentTextarea: Locator | null = null

      // 댓글 입력창이 이미 보이는지 확인
      for (const selector of textareaSelectors) {
        const loc = dialog.locator(selector).first()
        if (await loc.isVisible().catch(() => false)) {
          commentTextarea = loc
          this.log('댓글 입력창 발견', selector)
          break
        }
      }

      // 댓글 입력창이 없으면 "댓글 달기" 텍스트 클릭 시도
      if (!commentTextarea) {
        // "댓글 달기" 또는 "Add a comment" 텍스트 찾기
        const commentTriggerSelectors = [
          'span:has-text("댓글 달기")',
          'span:has-text("Add a comment")',
          'form span:has-text("댓글")',
          'section span:has-text("댓글 달기")'
        ]

        for (const selector of commentTriggerSelectors) {
          const trigger = dialog.locator(selector).first()
          if (await trigger.isVisible().catch(() => false)) {
            this.log('댓글 달기 텍스트 클릭', selector)
            await trigger.click({ force: true })
            await this.page.waitForTimeout(1500)
            break
          }
        }
      }

      // textarea 찾기
      for (const selector of textareaSelectors) {
        // dialog 내에서 찾기
        let loc = dialog.locator(selector).first()
        if (await loc.isVisible().catch(() => false)) {
          commentTextarea = loc
          break
        }
        // 페이지 전체에서 찾기
        loc = this.page.locator(selector).first()
        if (await loc.isVisible().catch(() => false)) {
          commentTextarea = loc
          break
        }
      }

      if (!commentTextarea) {
        this.log('댓글 입력 영역을 찾을 수 없음', `${username} 게시물 ${postIndex + 1}`)
        return false
      }

      // 스크린샷 및 콘텐츠 가져오기
      const screenshot = await dialog.screenshot({ type: 'jpeg' }).catch(() => null)
      if (!screenshot) {
        this.log('스크린샷 캡처 실패', `${username} 게시물 ${postIndex + 1}`)
        return false
      }
      const base64Image = screenshot.toString('base64')

      // 게시물 내용 가져오기
      const contentSelectors = ['h1', 'span[dir="auto"]', 'div._a9zs span']
      let content = ''
      for (const selector of contentSelectors) {
        const contentLoc = dialog.locator(selector).first()
        content = await contentLoc.textContent().catch(() => '') || ''
        if (content) break
      }

      // AI 댓글 생성
      const generatedComment = await this.options.onComment!(username, postIndex, base64Image, content)
      if (!generatedComment) {
        this.log('댓글 생성 실패/거부', `${username} 게시물 ${postIndex + 1}`)
        return false
      }

      // 댓글 입력 - contenteditable 요소에 더 안정적으로 입력
      await commentTextarea.click({ force: true })
      await this.page.waitForTimeout(500)

      // 기존 내용 삭제 (있을 경우)
      await this.page.keyboard.press('ControlOrMeta+A')
      await this.page.waitForTimeout(100)
      await this.page.keyboard.press('Backspace')
      await this.page.waitForTimeout(300)

      // 방법 1: type() 사용 (키보드 입력 시뮬레이션)
      await this.page.keyboard.type(generatedComment, { delay: 80 })
      await this.page.waitForTimeout(800)

      // 입력 확인
      const inputtedText = await commentTextarea.textContent().catch(() => '') ||
                           await commentTextarea.inputValue().catch(() => '') || ''

      // 입력이 안 됐으면 다른 방법 시도
      if (inputtedText.trim().length < generatedComment.length * 0.5) {
        this.log('댓글 입력 재시도', 'fill() 방식 사용')
        await commentTextarea.click({ force: true })
        await this.page.waitForTimeout(300)

        // 방법 2: fill() 사용 (직접 값 설정)
        try {
          await commentTextarea.fill(generatedComment)
        } catch {
          // contenteditable인 경우 evaluate 사용
          await commentTextarea.evaluate((el, text) => {
            (el as HTMLElement).innerText = text
            el.dispatchEvent(new Event('input', { bubbles: true }))
          }, generatedComment)
        }
        await this.page.waitForTimeout(500)
      }

      // 최종 입력 확인
      const finalText = await commentTextarea.textContent().catch(() => '') ||
                        await commentTextarea.inputValue().catch(() => '') || ''
      this.log('댓글 입력 완료', `"${finalText.substring(0, 30)}..." (${finalText.length}자)`)

      if (finalText.trim().length === 0) {
        this.log('댓글 입력 실패', '입력창에 텍스트가 없음', false)
        return false
      }

      // 게시 버튼 찾기 - AgentManager와 동일한 방식 사용
      // dialog 내에서 "게시" 또는 "Post" 버튼 찾기
      let postButton = dialog.getByRole('button').filter({ hasText: /^(게시|Post)$/ }).first()

      // dialog에서 못 찾으면 form에서 찾기
      if (!(await postButton.isVisible().catch(() => false))) {
        const form = dialog.locator('form').first()
        postButton = form.getByRole('button').filter({ hasText: /^(게시|Post)$/ }).first()
      }

      // form에서도 못 찾으면 페이지 전체에서 찾기 (단, 공유 모달 제외)
      if (!(await postButton.isVisible().catch(() => false))) {
        postButton = this.page.locator('form:has([role="textbox"])').getByRole('button').filter({ hasText: /^(게시|Post)$/ }).first()
      }

      // 마지막 시도: div[role="button"]으로 찾기
      if (!(await postButton.isVisible().catch(() => false))) {
        postButton = dialog.locator('div[role="button"]').filter({ hasText: /^(게시|Post)$/ }).first()
      }

      if (!(await postButton.isVisible().catch(() => false))) {
        this.log('게시 버튼을 찾을 수 없음', `${username} 게시물 ${postIndex + 1}`, false)
        return false
      }

      // 게시 버튼 상태 확인
      const isDisabled = await postButton.getAttribute('aria-disabled').catch(() => null)
      this.log('게시 버튼 상태', `disabled: ${isDisabled}`)

      if (isDisabled === 'true') {
        this.log('게시 버튼 비활성화 상태', '댓글 입력이 인식되지 않음', false)

        // 입력창에 포커스 후 재입력 시도
        await commentTextarea.click({ force: true })
        await this.page.waitForTimeout(300)
        await this.page.keyboard.press('ControlOrMeta+A')
        await this.page.keyboard.press('Backspace')
        await this.page.waitForTimeout(200)
        await this.page.keyboard.type(generatedComment, { delay: 50 })
        await this.page.waitForTimeout(1000)

        // 다시 확인
        const isStillDisabled = await postButton.getAttribute('aria-disabled').catch(() => null)
        if (isStillDisabled === 'true') {
          this.log('게시 버튼 여전히 비활성화', '댓글 게시 실패', false)
          return false
        }
      }

      // 게시 버튼 클릭
      this.log('게시 버튼 클릭', '')
      const postResult = await checkedAction(
        postButton,
        this.page,
        '댓글 게시',
        async (locator: Locator) => {
          await locator.click({ force: true })
        }
      )

      if (!(await this.waitForCommentPosted(dialog, commentTextarea, finalText))) {
        const shareModalOpen = await this.page
          .locator('[role="dialog"]:has(input[name="queryBox"])')
          .first()
          .isVisible()
          .catch(() => false)

        if (shareModalOpen) {
          this.log('공유 모달 감지 - 잘못된 버튼 클릭됨', '', false)
          await this.page.keyboard.press('Escape')
          await this.page.waitForTimeout(500)
        } else {
          this.log('댓글 게시 실패', `${username} 게시물 ${postIndex + 1} - 댓글이 확인되지 않음`, false)
        }

        return false
      }

      this.log('댓글 게시 완료', `${username} 게시물 ${postIndex + 1}`, true)
      return true
    } catch (error) {
      this.log('댓글 처리 중 오류', `${username}: ${error instanceof Error ? error.message : String(error)}`, false)
      return false
    }
  }

  /**
   * 게시물 모달에서 작성 날짜 추출
   */
  private async getPostDate(dialog: Locator): Promise<Date | null> {
    try {
      let datetime: string | null = null

      // 여러 셀렉터로 시도 (인스타그램 구조 변경 대응)
      const selectors = [
        'time[datetime]',                    // 기본 time 태그
        'a[href*="/p/"] time[datetime]',     // 게시물 링크 내 time
        'span time[datetime]',               // span 내 time
        '[class*="_aaco"] time[datetime]',   // 인스타그램 클래스 내 time
      ]

      // 1. dialog 내에서 찾기
      for (const selector of selectors) {
        const element = dialog.locator(selector).first()
        datetime = await element.getAttribute('datetime', { timeout: 3000 }).catch(() => null)
        if (datetime) {
          this.log('날짜 추출 성공', `셀렉터: ${selector}`)
          break
        }
      }

      // 2. dialog에서 못 찾으면 페이지 전체에서 찾기
      if (!datetime) {
        this.log('날짜 추출', 'dialog에서 못찾음, 페이지 전체 검색...')
        const pageSelectors = [
          '[role="dialog"] time[datetime]',
          'article time[datetime]',
          '[role="dialog"] a[href*="/p/"] time[datetime]',
        ]
        for (const selector of pageSelectors) {
          const element = this.page.locator(selector).first()
          datetime = await element.getAttribute('datetime', { timeout: 3000 }).catch(() => null)
          if (datetime) {
            this.log('날짜 추출 성공 (페이지)', `셀렉터: ${selector}`)
            break
          }
        }
      }

      if (!datetime) {
        this.log('날짜 추출 실패', '모든 셀렉터에서 time[datetime] 찾지 못함')
        return null
      }

      const postDate = new Date(datetime)
      this.log('게시물 날짜 확인', `${datetime} → ${postDate.toLocaleDateString()}`)
      return postDate
    } catch (error) {
      this.log('날짜 추출 오류', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /**
   * 게시물이 지정된 개월 수보다 오래되었는지 확인
   */
  private isPostTooOld(postDate: Date, maxMonths: number): boolean {
    const now = new Date()
    const monthsDiff = (now.getFullYear() - postDate.getFullYear()) * 12
                     + (now.getMonth() - postDate.getMonth())
    return monthsDiff >= maxMonths
  }

  /**
   * 게시물 모달 닫기 (날짜 스킵 시 사용)
   */
  private async closePostModal(): Promise<void> {
    try {
      const closeButton = this.page.getByLabel(/닫기|Close/).first()
      if (await closeButton.isVisible().catch(() => false)) {
        await closeButton.click()
        await this.page.waitForTimeout(500)
      } else {
        await this.page.keyboard.press('Escape')
        await this.page.waitForTimeout(500)
      }
    } catch {
      await this.page.keyboard.press('Escape')
    }
  }

  private async closeModal(): Promise<void> {
    try {
      await this.page.waitForTimeout(500)
      const closeButton = this.page.getByLabel(/닫기|Close/).first()
      if (await closeButton.isVisible().catch(() => false)) {
        await closeButton.click()
        await this.page.waitForTimeout(500)
      }
    } catch {
      // ESC 키로 닫기 시도
      await this.page.keyboard.press('Escape')
    }
  }
}
