/**
 * Draws the colour–magnitude diagram on a canvas: the density of stars over BP − RP and absolute G, coloured by BP − RP,
 * so dense ridges glow and lone stars stay dots.
 */
const COLOR: [number, number] = [-0.5, 4.5], MAG: [number, number] = [-5, 17]
const BG = [14, 12, 11]
const RAMP: [number, number[]][] = [
  [-0.5, [95, 120, 190]], [0, [130, 150, 205]], [0.5, [190, 195, 210]], [0.8, [240, 232, 218]], [1, [245, 215, 170]],
  [1.4, [245, 185, 115]], [2, [250, 155, 85]], [2.7, [255, 130, 70]], [3.5, [215, 100, 55]], [4.5, [150, 65, 40]],
]
export const DIAGRAM_W = 1400, DIAGRAM_H = 1500
const SIDE = 800

function rampColor(c: number): number[] {
  const i = RAMP.findIndex(([x]) => x >= c)
  if (i < 0) return RAMP[RAMP.length - 1][1]
  if (i === 0) return RAMP[0][1]
  const [a, ca] = RAMP[i - 1], [b, cb] = RAMP[i], f = (c - a) / (b - a)
  return ca.map((v, k) => v + (cb[k] - v) * f)
}

function blur(v: Float32Array, sigma: number): Float32Array {
  const r = Math.max(1, Math.round(3 * sigma))
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)))
  const sum = k.reduce((a, b) => a + b, 0)
  const pass = (src: Float32Array, step: number, along: (i: number) => number) => {
    const out = new Float32Array(src.length)
    for (let i = 0; i < src.length; i++) {
      if (!src[i]) continue
      const p = along(i)
      for (let d = -r; d <= r; d++) if (p + d >= 0 && p + d < SIDE) out[i + d * step] += (src[i] * k[d + r]) / sum
    }
    return out
  }
  return pass(pass(v, 1, (i) => i % SIDE), SIDE, (i) => Math.floor(i / SIDE))
}

function density(color: Float32Array, mag: Float32Array): HTMLCanvasElement {
  const h = new Float32Array(SIDE * SIDE)
  for (let i = 0; i < color.length; i++) {
    const x = Math.floor(((color[i] - COLOR[0]) / (COLOR[1] - COLOR[0])) * SIDE), y = Math.floor(((mag[i] - MAG[0]) / (MAG[1] - MAG[0])) * SIDE)
    if (x >= 0 && x < SIDE && y >= 0 && y < SIDE) h[y * SIDE + x]++
  }
  // few stars need bigger dots to be seen at all
  const dot = color.length < 3000 ? 1.4 : color.length < 20_000 ? 0.9 : 0.55
  const fine = blur(h, dot), sharp = blur(h, dot * 0.8), soft = blur(h, 2.5)
  const d = fine.map((v, i) => { const w = Math.min(1, soft[i] / 3); return v * w + sharp[i] * (1 - w) })
  const occupied: number[] = []
  for (let i = 0; i < h.length; i++) if (h[i]) occupied.push(d[i])
  occupied.sort((a, b) => a - b)
  const norm = Math.log1p((occupied[Math.floor(occupied.length * 0.997)] ?? 1) * 3)
  const img = new ImageData(SIDE, SIDE)
  for (let x = 0; x < SIDE; x++) {
    const col = rampColor(COLOR[0] + ((x + 0.5) / SIDE) * (COLOR[1] - COLOR[0]))
    for (let y = 0; y < SIDE; y++) {
      const i = y * SIDE + x, v = Math.min(1, Math.log1p(d[i] * 3) / norm) ** 0.9
      for (let k = 0; k < 3; k++) img.data[i * 4 + k] = BG[k] + v * (col[k] - BG[k])
      img.data[i * 4 + 3] = 255
    }
  }
  const cv = document.createElement('canvas')
  cv.width = cv.height = SIDE
  cv.getContext('2d')!.putImageData(img, 0, 0)
  return cv
}

export function drawDiagram(cv: HTMLCanvasElement, color: Float32Array, mag: Float32Array, title: string, subtitle: string) {
  cv.width = DIAGRAM_W; cv.height = DIAGRAM_H
  const ctx = cv.getContext('2d')!
  ctx.fillStyle = `rgb(${BG})`
  ctx.fillRect(0, 0, DIAGRAM_W, DIAGRAM_H)
  const left = 120, top = 160, w = 1240, h = 1230
  ctx.drawImage(density(color, mag), left, top, w, h)
  const px = (c: number) => left + (w * (c - COLOR[0])) / (COLOR[1] - COLOR[0])
  const py = (m: number) => top + (h * (m - MAG[0])) / (MAG[1] - MAG[0])
  const text = (s: string, x: number, y: number, size: number, fill: string, align: CanvasTextAlign = 'left') => {
    ctx.font = `${size}px ui-monospace, Menlo, Consolas, monospace`
    ctx.fillStyle = fill; ctx.textAlign = align
    ctx.fillText(s, x, y)
  }
  const light = '#e8e2d8', grey = '#aaa49c', dim = '#6e6963'
  const line = (x1: number, y1: number, x2: number, y2: number, stroke: string) => { ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke() }
  line(left, top + h, left + w, top + h, '#46423c')
  for (let c = 0; c <= 4; c++) { line(px(c), top + h, px(c), top + h + 8, '#46423c'); text(String(c), px(c), top + h + 32, 19, dim, 'center') }
  for (let m = -4; m <= 16; m += 4) { line(left - 8, py(m), left, py(m), '#46423c'); text(m < 0 ? `−${-m}` : String(m), left - 16, py(m) + 6, 19, dim, 'right') }
  // the Sun, for scale
  ctx.strokeStyle = light; ctx.beginPath(); ctx.arc(px(0.82), py(4.67), 8, 0, 2 * Math.PI); ctx.stroke()
  line(px(0.82) - 7, py(4.67) + 4, px(0.45), py(5.7), dim)
  text('Sun', px(0.45), py(6), 19, light, 'right')
  text(title, 40, 54, 27, light)
  text(subtitle, 40, 94, 18, grey)
  text('↑ brighter (absolute G magnitude)', 40, 134, 18, grey)
  text('← hotter, bluer', left, 1460, 19, grey)
  text('BP − RP', left + w / 2, 1460, 18, grey, 'center')
  text('cooler, redder →', left + w, 1460, 19, grey, 'right')
  text('owlastro.com · Gaia DR3 (ESA/Gaia/DPAC) · no correction for dust', left + w, 1488, 14, dim, 'right')
}
