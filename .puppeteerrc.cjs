const { join } = require('path')

/**
 * @type {import("puppeteer").Configuration}
 */
module.exports = {
  // 앱은 설치된 Google Chrome 을 쓰므로 내려받지 않는다
  skipDownload: true,
  // Changes the cache location for Puppeteer.
  cacheDirectory: join(__dirname, '.cache', 'puppeteer')
}
