import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import { app, BrowserWindow, dialog, shell, powerSaveBlocker } from 'electron'
import ProgressBar from 'electron-progressbar'
import { autoUpdater } from 'electron-updater'
import { join } from 'path'
import icon from '../../resources/icon.png?asset'
import { setMainWindow } from './autoUpdater'
import { registerIpcHandlers } from './ipcHandlers'

let powerSaveBlockerId: number | null = null

export function startPowerSaveBlocker(): void {
  if (powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start('prevent-display-sleep')
    console.log('화면 보호기 및 절전 모드 방지 시작됨')
  }
}

export function stopPowerSaveBlocker(): void {
  if (powerSaveBlockerId !== null) {
    powerSaveBlocker.stop(powerSaveBlockerId)
    powerSaveBlockerId = null
    console.log('화면 보호기 및 절전 모드 방지 중지됨')
  }
}

const RELEASES_URL = 'https://github.com/LCNINE/agent-a/releases/latest'

// 미서명 macOS 앱은 자동 설치가 거부되므로 알림만 띄운다
const NOTIFY_ONLY = process.platform === 'darwin'

let progressBar: any = null
let quitting = false

function createWindow(): void {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 800,
    height: 700,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    },
    titleBarStyle: 'hidden'
  })

  // macOS 는 창을 닫아도 앱이 살아 있으므로 숨겼다가 Dock 클릭 때 다시 보여 준다
  if (process.platform === 'darwin') {
    mainWindow.setWindowButtonVisibility(false)

    mainWindow.on('close', (event) => {
      if (quitting) return

      event.preventDefault()
      mainWindow.hide()
    })
  }

  registerIpcHandlers(mainWindow)
  setMainWindow(mainWindow)

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true

  let updateInProgress = false

  autoUpdater.on('checking-for-update', () => {
    console.log('업데이트 확인 중...')
  })

  autoUpdater.on('update-available', (info) => {
    if (NOTIFY_ONLY) {
      dialog
        .showMessageBox({
          type: 'info',
          title: '업데이트 확인',
          message: `v${info.version} 버전이 나왔습니다.`,
          detail: '새 dmg 파일을 받아 앱을 교체해 주세요.',
          buttons: ['다운로드 페이지 열기', '나중에']
        })
        .then((result) => {
          if (result.response === 0) shell.openExternal(RELEASES_URL)
        })

      return
    }

    dialog
      .showMessageBox({
        type: 'info',
        title: '업데이트 확인',
        message: '새로운 버전이 있습니다. 지금 다운로드 하시겠습니까?',
        buttons: ['예', '아니오']
      })
      .then((result) => {
        if (result.response === 0) {
          // 즉시 다운로드 시작
          autoUpdater.downloadUpdate()

          // 프로그레스바 표시
          if (!progressBar) {
            progressBar = new ProgressBar({
              title: '업데이트 다운로드 중...'
            })
          }
        }
      })
  })

  autoUpdater.once('download-progress', () => {
    if (progressBar) return

    progressBar = new ProgressBar({
      text: '다운로드 중...',
      detail: '업데이트를 다운로드하고 있습니다...'
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    console.log('업데이트가 다운로드 되었습니다:', info)
    if (progressBar) {
      progressBar.setCompleted()
      progressBar = null
    }

    dialog
      .showMessageBox({
        type: 'info',
        title: '업데이트 준비 완료',
        message: '새로운 버전이 설치 준비되었습니다. 지금 재시작하시겠습니까?',
        detail: '재시작 후 자동으로 업데이트가 적용됩니다.',
        buttons: ['재시작', '나중에']
      })
      .then((result) => {
        if (result.response === 0) {
          setImmediate(() => {
            app.removeAllListeners('window-all-closed')
            autoUpdater.quitAndInstall(false, true)
          })
        }
      })
  })

  autoUpdater.on('error', (err) => {
    updateInProgress = false
    if (progressBar) {
      progressBar.close()
      progressBar = null
    }

    console.error('업데이트 중 오류 발생:', err)
    if (NOTIFY_ONLY) return

    dialog.showErrorBox('업데이트 오류', '업데이트 중 오류가 발생했습니다.\n' + err.message)
  })

  // 초기 업데이트 확인은 앱 시작 3초 후에 실행
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((err) => {
      console.error('초기 업데이트 확인 중 오류 발생:', err)
    })
  }, 3000)
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.electron')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()

  setupAutoUpdater()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    const [mainWindow] = BrowserWindow.getAllWindows()

    if (mainWindow) mainWindow.show()
    else createWindow()
  })
})

app.on('before-quit', () => {
  quitting = true
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app"s specific main process
// code. You can also put them in separate files and require them here.
