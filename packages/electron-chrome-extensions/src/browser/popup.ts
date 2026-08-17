import { EventEmitter } from 'node:events'
import { BrowserWindow, Session } from 'electron'
import { getAllWindows } from './api/common'
import debug from 'debug'

const d = debug('electron-chrome-extensions:popup')

export interface PopupAnchorRect {
  x: number
  y: number
  width: number
  height: number
}

interface PopupViewOptions {
  extensionId: string
  session: Session
  parent: Electron.BaseWindow
  url: string
  anchorRect: PopupAnchorRect
  alignment?: string
}

const supportsPreferredSize = () => {
  const major = parseInt(process.versions.electron.split('.').shift() || '', 10)
  return major >= 12
}

export class PopupView extends EventEmitter {
  static POSITION_PADDING = 5

  static BOUNDS = {
    minWidth: 25,
    minHeight: 25,
    maxWidth: 800,
    maxHeight: 600,
  }

  browserWindow?: BrowserWindow
  parent?: Electron.BaseWindow
  extensionId: string

  private anchorRect: PopupAnchorRect
  private destroyed: boolean = false
  private hidden: boolean = true
  private alignment?: string

  /** Preferred size changes are only received in Electron v12+ */
  private usingPreferredSize = supportsPreferredSize()

  private readyPromise: Promise<void>

  constructor(opts: PopupViewOptions) {
    super()

    this.parent = opts.parent
    this.extensionId = opts.extensionId
    this.anchorRect = opts.anchorRect
    this.alignment = opts.alignment

    this.browserWindow = new BrowserWindow({
      show: false,
      frame: false,
      parent: opts.parent,
      movable: false,
      maximizable: false,
      minimizable: false,
      // https://github.com/electron/electron/issues/47579
      fullscreenable: false,
      resizable: false,
      skipTaskbar: true,
      backgroundColor: '#ffffff',
      roundedCorners: false,
      webPreferences: {
        session: opts.session,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        contextIsolation: true,
        enablePreferredSizeMode: true,
      },
    })

    const untypedWebContents = this.browserWindow.webContents as any
    untypedWebContents.on('preferred-size-changed', this.updatePreferredSize)

    this.browserWindow.webContents.on('devtools-closed', this.maybeClose)
    this.browserWindow.on('blur', this.maybeClose)
    this.browserWindow.on('closed', this.destroy)
    this.parent.once('closed', this.destroy)

    this.readyPromise = this.load(opts.url)
  }

  private show() {
    this.hidden = false
    this.browserWindow?.show()
  }

  private async load(url: string): Promise<void> {
    const win = this.browserWindow!

    // Chrome sizes popups from the FIRST layout, before the extension's JS can
    // react to the viewport. Emulate it: measure at dom-ready, when only the
    // static CSS has applied. An explicit width/height on html/body that
    // differs from the viewport is the popup's declared size (Proton Pass:
    // html/body at 600x430 via CSS vars).
    win.webContents.once('dom-ready', async () => {
      if (this.destroyed || !this.hidden) return
      try {
        const size = await win.webContents.executeJavaScript(
          `((${() => {
            const px = (v: string) => {
              const n = Math.ceil(parseFloat(v) || 0)
              return n > 0 ? n : 0
            }
            const de = document.documentElement
            const body = document.body
            const widths = [
              px(getComputedStyle(de).width),
              body ? px(getComputedStyle(body).width) : 0,
            ].filter((n) => n && n !== innerWidth)
            const heights = [
              px(getComputedStyle(de).height),
              body ? px(getComputedStyle(body).height) : 0,
            ].filter((n) => n && n !== innerHeight)
            return {
              width: widths.length ? Math.min(...widths) : 0,
              height: heights.length ? Math.min(...heights) : 0,
            }
          }})())`,
        )
        if (this.destroyed || !this.hidden) return
        if (size?.width && size?.height) {
          this.setSize(size)
          this.updatePosition()
          this.show()
        }
      } catch {}
    })

    try {
      await win.webContents.loadURL(url)
    } catch (e) {
      console.error(e)
    }

    if (this.destroyed) return

    if (this.usingPreferredSize) {
      // Lay out at max size while hidden and let preferred-size events SHRINK
      // the window to fit. Starting at min size breaks responsive extensions:
      // they see a 25px viewport, switch to a fluid/compact layout (width:
      // 100%), and then the preferred size never reports the real dimensions
      // (seen with Proton Pass, which declares html/body at 600x430 but locks
      // to the viewport when it looks tiny).
      this.setSize({ width: PopupView.BOUNDS.maxWidth, height: PopupView.BOUNDS.maxHeight })

      // Fallback: if no preferred-size event fires, measure the document.
      await new Promise((resolve) => setTimeout(resolve, 350))
      if (this.destroyed) return

      if (this.hidden) {
        const win = this.browserWindow
        if (win && !win.webContents.isDestroyed()) {
          try {
            const size = await win.webContents.executeJavaScript(
              `((${() => {
                // Laid out at max bounds. An explicit CSS size on html/body
                // (differing from the viewport) is the document's real size;
                // otherwise fall back to the union of the body's children.
                const de = document.documentElement
                const body = document.body
                const px = (v: string) => {
                  const n = Math.ceil(parseFloat(v) || 0)
                  return n > 0 ? n : 0
                }
                const widths = [
                  px(getComputedStyle(de).width),
                  body ? px(getComputedStyle(body).width) : 0,
                ].filter((n) => n && n !== innerWidth)
                const heights = [
                  px(getComputedStyle(de).height),
                  body ? px(getComputedStyle(body).height) : 0,
                ].filter((n) => n && n !== innerHeight)
                let ux = 0
                let uy = 0
                if (body) {
                  for (const el of Array.from(body.children)) {
                    const r = el.getBoundingClientRect()
                    ux = Math.max(ux, r.right)
                    uy = Math.max(uy, r.bottom)
                  }
                }
                return {
                  width: widths.length ? Math.min(...widths) : Math.ceil(ux) || innerWidth,
                  height: heights.length ? Math.min(...heights) : Math.ceil(uy) || innerHeight,
                }
              }})())`,
            )
            if (this.destroyed) return
            if (size?.width) {
              this.setSize(size)
              this.updatePosition()
            }
          } catch {}
        }
        this.show()
      }
    } else {
      // Set large initial size to avoid overflow
      this.setSize({ width: PopupView.BOUNDS.maxWidth, height: PopupView.BOUNDS.maxHeight })

      // Wait for content and layout to load
      await new Promise((resolve) => setTimeout(resolve, 100))
      if (this.destroyed) return

      await this.queryPreferredSize()
      if (this.destroyed) return

      this.show()
    }
  }

  destroy = () => {
    if (this.destroyed) return

    this.destroyed = true

    d(`destroying ${this.extensionId}`)

    if (this.parent) {
      if (!this.parent.isDestroyed()) {
        this.parent.off('closed', this.destroy)
      }
      this.parent = undefined
    }

    if (this.browserWindow) {
      if (!this.browserWindow.isDestroyed()) {
        const { webContents } = this.browserWindow

        if (!webContents.isDestroyed() && webContents.isDevToolsOpened()) {
          webContents.closeDevTools()
        }

        this.browserWindow.off('closed', this.destroy)
        this.browserWindow.destroy()
      }

      this.browserWindow = undefined
    }
  }

  isDestroyed() {
    return this.destroyed
  }

  /** Resolves when the popup finishes loading. */
  whenReady() {
    return this.readyPromise
  }

  setSize(rect: Partial<Electron.Rectangle>) {
    if (!this.browserWindow || !this.parent) return

    const width = Math.floor(
      Math.min(PopupView.BOUNDS.maxWidth, Math.max(rect.width || 0, PopupView.BOUNDS.minWidth)),
    )

    const height = Math.floor(
      Math.min(PopupView.BOUNDS.maxHeight, Math.max(rect.height || 0, PopupView.BOUNDS.minHeight)),
    )

    const size = { width, height }
    d(`setSize`, size)

    this.emit('will-resize', size)

    this.browserWindow?.setBounds({
      ...this.browserWindow.getBounds(),
      ...size,
    })

    this.emit('resized')
  }

  private maybeClose = () => {
    // Keep open if webContents is being inspected
    if (!this.browserWindow?.isDestroyed() && this.browserWindow?.webContents.isDevToolsOpened()) {
      d('preventing close due to DevTools being open')
      return
    }

    // For extension popups with a login form, the user may need to access a
    // program outside of the app. Closing the popup would then add
    // inconvenience.
    if (!getAllWindows().some((win) => win.isFocused())) {
      d('preventing close due to focus residing outside of the app')
      return
    }

    this.destroy()
  }

  private updatePosition() {
    if (!this.browserWindow || !this.parent) return

    const winBounds = this.parent.getBounds()
    const winContentBounds = this.parent.getContentBounds()
    const nativeTitlebarHeight = winBounds.height - winContentBounds.height

    const viewBounds = this.browserWindow.getBounds()

    let x = winBounds.x + this.anchorRect.x + this.anchorRect.width - viewBounds.width
    let y =
      winBounds.y +
      nativeTitlebarHeight +
      this.anchorRect.y +
      this.anchorRect.height +
      PopupView.POSITION_PADDING

    // If aligned to a differently then we need to offset the popup position
    if (this.alignment?.includes('right')) x = winBounds.x + this.anchorRect.x
    if (this.alignment?.includes('top'))
      y =
        winBounds.y +
        nativeTitlebarHeight -
        viewBounds.height +
        this.anchorRect.y -
        PopupView.POSITION_PADDING

    // Convert to ints
    x = Math.floor(x)
    y = Math.floor(y)

    const position = { x, y }
    d(`updatePosition`, position)

    this.emit('will-move', position)

    this.browserWindow.setBounds({
      ...this.browserWindow.getBounds(),
      ...position,
    })

    this.emit('moved')
  }

  /** Backwards compat for Electron <12 */
  private async queryPreferredSize() {
    if (this.usingPreferredSize || this.destroyed) return

    const rect = await this.browserWindow!.webContents.executeJavaScript(
      `((${() => {
        const rect = document.body.getBoundingClientRect()
        return { width: rect.width, height: rect.height }
      }})())`,
    )

    if (this.destroyed) return

    this.setSize({ width: rect.width, height: rect.height })
    this.updatePosition()
  }

  private updatePreferredSize = (event: Electron.Event, size: Electron.Size) => {
    d('updatePreferredSize', size)
    this.usingPreferredSize = true

    // A degenerate preferred size is layout noise (transient reflow, content
    // not painted yet) — sizing to it would trap responsive extensions in a
    // tiny viewport (Proton Pass renders as a ~50px sliver otherwise). Before
    // first reveal, let dom-ready/fallback measurement handle it; after
    // reveal, ignore implausibly small shrink events.
    if (this.hidden && (size.width < 50 || size.height < 50)) return
    if (!this.hidden && (size.width < 150 || size.height < 100)) return

    this.setSize(size)
    this.updatePosition()

    // Wait to reveal popup until it's sized and positioned correctly
    if (this.hidden) this.show()
  }
}
