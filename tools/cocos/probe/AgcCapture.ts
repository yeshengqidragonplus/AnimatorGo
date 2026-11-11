import { _decorator, Animation, Camera, Component, Director, RenderTexture, director, log } from 'cc'
import { JSB } from 'cc/env'

const { ccclass, property } = _decorator

/**
 * 探针用的采帧组件(挂在 Canvas 上,cocos_view.py 负责装进工程):场景里第一个 Animation 的每条剪辑按固定时刻定格
 * (别的 Animation 有同名剪辑的一起定格 —— 多角色探针放两份同一个骨架),顺带报上一帧的 draw call 数,
 * 相机渲到 RenderTexture,读像素 POST 给 tools/cocos/collect.mjs 存成 PNG。
 *
 * Web 和原生(JSB)同一份代码 —— 原生没有 canvas.toDataURL,只能走 readPixels;原生的 XMLHttpRequest 能直接发 Uint8Array。
 * 跑完按 next 跳下一个场景,没有 next 就发一个 all_done 标记,外面轮询到它就收工。场景里没有动画(混合探针)就采一帧 setup。
 */
@ccclass('AgcCapture')
export class AgcCapture extends Component {
  @property tag = ''
  @property steps = 4
  @property next = ''
  @property server = 'http://127.0.0.1:8082'

  private _rt: RenderTexture | null = null
  private _anims: Animation[] = []
  private _drawCalls = 0
  private _jobs: { clip: string; t: number; idx: number }[] = []
  private _pending: { clip: string; t: number; idx: number } | null = null
  private _wait = 0
  private _done = false

  start(): void {
    const cam = this.getComponentInChildren(Camera)
    if (!cam) {
      console.error('AgcCapture:场景里没有相机')
      return
    }
    const rt = new RenderTexture()
    rt.reset({ width: 960, height: 640 })
    cam.targetTexture = rt
    this._rt = rt
    this._anims = this.getComponentsInChildren(Animation)
    // 画完那一刻的 draw call 数(present 之后会清零)
    director.on(Director.EVENT_AFTER_DRAW, this._countDrawCalls, this)
    const first = this._anims[0]
    if (first) {
      for (const clip of first.clips) {
        if (!clip) continue
        for (let i = 0; i < this.steps; i++) this._jobs.push({ clip: clip.name, t: (clip.duration * i) / this.steps, idx: i })
      }
    }
    if (this._jobs.length === 0) this._jobs.push({ clip: '', t: 0, idx: 0 })
    this._wait = 5
    log(`AgcCapture ${this.tag}:${this._jobs.length} 帧,${JSB ? '原生' : 'Web'}`)
  }

  onDestroy(): void {
    director.off(Director.EVENT_AFTER_DRAW, this._countDrawCalls, this)
  }

  private _countDrawCalls(): void {
    this._drawCalls = director.root!.device.numDrawCalls
  }

  update(): void {
    if (this._done || !this._rt) return
    if (this._wait > 0) {
      this._wait--
      return
    }
    const pending = this._pending
    if (pending) {
      // 定格后等了两帧,RenderTexture 里是上一帧画完的结果
      const px = this._rt.readPixels()
      if (px) this._send(`${this.tag}_${pending.clip || 'setup'}_${pending.idx}.png`, px, `w=960&h=640&plat=${JSB ? 'jsb' : 'web'}&dc=${this._drawCalls}`)
      this._pending = null
    }
    const job = this._jobs.shift()
    if (!job) {
      this._finish()
      return
    }
    if (job.clip) {
      for (const anim of this._anims) {
        const st = anim.getState(job.clip)
        if (!st) continue
        st.play()
        st.pause()
        st.time = job.t
        st.sample()
      }
    }
    this._pending = job
    this._wait = 2
  }

  private _finish(): void {
    this._done = true
    if (this.next) {
      director.loadScene(this.next)
    } else {
      this._send('all_done.txt', new Uint8Array([49]), 'raw=1')
    }
  }

  private _send(name: string, body: Uint8Array, extra: string): void {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${this.server}/save?name=${encodeURIComponent(name)}&${extra}`)
    xhr.onerror = (): void => console.error(`AgcCapture:发不出去 ${name}`)
    xhr.send(body)
  }
}
