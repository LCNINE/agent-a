// src/main/agent/common/browser.ts
import { execSync } from 'child_process'
import { app } from 'electron'
import log from 'electron-log'
import ProgressBar from 'electron-progressbar'
import fs, { createWriteStream } from 'fs'
import http from 'http'
import https from 'https'
import { join } from 'path'
import { pipeline } from 'stream'
import { LoginCredentials } from '../../..'
import { chromium } from 'playwright-extra'
import StealthPlugin from 'puppeteer-extra-plugin-stealth'

async function checkUrlExists(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proto = !url.charAt(4).localeCompare('s') ? https : http

    const request = proto.get(url, (response) => {
      resolve(response.statusCode === 200)
    })

    request.on('error', () => {
      resolve(false)
    })
  })
}

async function ensureChromium(): Promise<string> {
  const appPath = app.getPath('userData')
  const chromePath = join(appPath, '.cache', 'puppeteer', 'chrome')

  try {
    const version = '1108766'
    const platform =
      process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'
    const arch = process.arch === 'x64' ? 'x64' : 'x86'

    const getFileName = (platform: string) => {
      switch (platform.toLowerCase()) {
        case 'win':
          return 'chrome-win32.zip'
        case 'mac':
          return 'chrome-mac.zip'
        case 'linux':
          return 'chrome-linux.zip'
        default:
          return 'chrome-win32.zip'
      }
    }

    const chromeExePath = join(chromePath, 'chrome-win64', 'chrome.exe')

    if (!fs.existsSync(chromeExePath)) {
      log.info('Installing Chrome...')

      const downloadUrl = `https://storage.googleapis.com/chrome-for-testing-public/133.0.6943.53/win64/chrome-win64.zip`

      log.info('Download URL:', downloadUrl)

      const exists = await checkUrlExists(downloadUrl)
      if (!exists) {
        throw new Error(`Invalid Chromium version: ${version}`)
      }

      const progressBar = new ProgressBar({
        indeterminate: false,
        text: 'Chrome Downloading...',
        detail: 'Please wait...',
        browserWindow: {
          webPreferences: {
            nodeIntegration: true
          }
        }
      })

      fs.mkdirSync(chromePath, { recursive: true })

      const zipPath = join(chromePath, 'chrome.zip')

      try {
        await downloadFile(downloadUrl, zipPath)

        if (process.platform === 'win32') {
          execSync(
            `powershell -command "Expand-Archive -Path '${zipPath}' -DestinationPath '${chromePath}'"`
          )
        } else {
          execSync(`unzip -o '${zipPath}' -d '${chromePath}'`, { encoding: 'utf8' })
        }

        fs.unlinkSync(zipPath)
        progressBar.close()
      } catch (error) {
        progressBar.close()
        log.error('Download or decompression failed:', error)
        throw new Error(
          `Chrome installation failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }

    return chromeExePath
  } catch (error) {
    log.error('Chrome Installation failed:', error)
    throw new Error(
      `Chrome installation failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

async function downloadFile(url: string, dest: string): Promise<void> {
  const proto = !url.charAt(4).localeCompare('s') ? https : http

  return new Promise((resolve, reject) => {
    const file = createWriteStream(dest)

    const request = proto.get(url, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`Download failed: ${response.statusCode}`))
        return
      }

      pipeline(response, file, (err) => {
        if (err) {
          reject(err)
          return
        }
        resolve()
      })
    })

    request.on('error', (err) => {
      file.close()
      fs.unlink(dest, () => reject(err))
    })
  })
}

export async function startBrowser(credentials: LoginCredentials) {
  try {
    const userDataDirPath = join(app.getPath('userData'), 'accountData', credentials.username)
    const context = await chromium.use(StealthPlugin()).launchPersistentContext(userDataDirPath, {
      headless: false,
      channel: 'chrome',
      viewport: { width: 1024, height: 650 },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu',
        '--window-size=1024,650'
      ]
    })

    context.on('close', () => {
      log.info('브라우저 컨텍스트가 닫혔습니다.')
    })

    return context
  } catch (error) {
    log.error('브라우저 시작 실패:', error)

    if (error instanceof Error && error.message.includes("distribution 'chrome' is not found")) {
      throw new Error('Google Chrome 이 없습니다. https://www.google.com/chrome 에서 설치해 주세요.')
    }

    throw new Error(`브라우저 시작 실패: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export { ensureChromium }
