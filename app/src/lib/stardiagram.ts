/**
 * Star diagram: which Gaia DR3 stars show in a plate-solved image, for a colour–magnitude (Hertzsprung–Russell)
 * diagram. Gaia stars (with parallax and colour) come tile by tile from /api/gaia; each is predicted onto the image
 * with the plate solution, a polynomial takes up the distortion left over, and a star counts when a peak of the image
 * sits on it. Pure TypeScript, so it runs in a worker.
 */
import { ang2pixNest, deproject, discTiles, project, separation, type CatStar, type Solution, type Star } from './platesolve.ts'

export interface GaiaStar {
  ra: number; dec: number
  /** apparent G magnitude, BP − RP colour, parallax (mas), parallax over its error, astrometric fit quality; NaN if unknown */
  g: number; color: number; plx: number; plxSnr: number; ruwe: number
}

/** A distance good enough to place the star: known to 10%, from a clean fit, with a colour. */
export const plottable = (s: GaiaStar) => s.plxSnr > 10 && s.ruwe < 1.4 && s.plx > 0 && Number.isFinite(s.color)
export const absoluteMag = (s: GaiaStar) => s.g + 5 * Math.log10(s.plx) - 10
export const lightYears = (s: GaiaStar) => (1000 / s.plx) * 3.26156

export function parseGaia(csv: string): GaiaStar[] {
  const out: GaiaStar[] = []
  const lines = csv.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(',')
    if (c.length < 7) continue
    const [ra, dec, g, color, plx, plxSnr, ruwe] = c.map((v) => (v.trim() ? +v : NaN))
    if (Number.isFinite(ra) && Number.isFinite(dec) && Number.isFinite(g)) out.push({ ra, dec, g, color, plx, plxSnr, ruwe })
  }
  return out
}

const ROW_CAP = 50_000
const maxMag = (level: number) => (level <= 3 ? 13 : level === 4 ? 15 : level === 5 ? 17 : 19)

let active = 0
const waiting: (() => void)[] = []
/** At most 4 requests to the archive at a time. */
async function limited<T>(f: () => Promise<T>): Promise<T> {
  while (active >= 4) await new Promise<void>((r) => waiting.push(r))
  active++
  try { return await f() } finally { active--; waiting.shift()?.() }
}

const cache = new Map<string, Promise<GaiaStar[]>>()

/** One tile, split into its four children when the archive's row limit filled it. */
export function gaiaTile(level: number, pix: number, g: number): Promise<GaiaStar[]> {
  const key = `${level}/${pix}/${g}`
  let p = cache.get(key)
  if (p) return p
  p = (async () => {
    const stars = await limited(async () => {
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(`/api/gaia?level=${level}&pix=${pix}&g=${g}`).catch(() => null)
        if (res?.ok) return parseGaia(await res.text())
        if (attempt === 2) throw new Error('The Gaia archive did not answer. Try again in a few minutes.')
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)))
      }
    })
    if (stars.length < ROW_CAP || level >= 9) return stars
    const parts = await Promise.all([0, 1, 2, 3].map((k) => gaiaTile(level + 1, pix * 4 + k, g)))
    return parts.flat()
  })()
  p.catch(() => cache.delete(key))
  cache.set(key, p)
  return p
}

/** Catalogue stars around a position for the solver, brightest first: the stand-in when the CDS tiles don't answer. */
export async function gaiaArchiveCone(ra: number, dec: number, radius: number, density: number): Promise<CatStar[]> {
  const size = (k: number) => Math.sqrt(41253 / (12 * 4 ** k))
  let level = 6
  while (level > 3 && (2 * radius) / size(level) > 3) level--
  const g = Math.min(maxMag(level), density <= 5 ? 11 : density <= 20 ? 12 : density <= 80 ? 13 : density <= 300 ? 15 : 16)
  const pixels = discTiles(ra, dec, radius, level).filter(([j]) => j === level).map(([, n]) => n)
  const stars = (await Promise.all(pixels.map((n) => gaiaTile(level, n, g)))).flat()
  return stars.filter((s) => separation(ra, dec, s.ra, s.dec) <= radius).map((s) => ({ ra: s.ra, dec: s.dec, mag: s.g })).sort((a, b) => a.mag - b.mag)
}

// ---------------------------------------------------------------- the field

/** Pixel → sky and back, for a solved image of width × height. */
export interface Frame {
  width: number; height: number
  sky: (x: number, y: number) => [number, number]
  pixel: (ra: number, dec: number) => [number, number] | null
  /** square degrees on the sky */
  area: number
}

function lsq(rows: number[][], rhs: number[]): number[] | null {
  const n = rows[0].length, A = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0))
  rows.forEach((r, k) => { for (let i = 0; i < n; i++) { for (let j = i; j < n; j++) A[i][j] += r[i] * r[j]; A[i][n] += r[i] * rhs[k] } })
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) A[i][j] = A[j][i]
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
    if (Math.abs(A[p][c]) < 1e-12) return null
    ;[A[c], A[p]] = [A[p], A[c]]
    for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c] / A[c][c]; if (f) for (let j = c; j <= n; j++) A[r][j] -= f * A[c][j] }
  }
  return A.map((r, i) => r[n] / r[i])
}

/** Every product u^i v^j with i + j ≤ degree. */
function terms(u: number, v: number, degree: number): number[] {
  const out: number[] = []
  for (let i = 0, ui = 1; i <= degree; i++, ui *= u) for (let j = 0, vj = 1; j <= degree - i; j++, vj *= v) out.push(ui * vj)
  return out
}
const dot = (t: number[], c: number[]) => t.reduce((a, v, i) => a + v * c[i], 0)

/**
 * The frame of a solution, at a size that may differ from the one that was solved. The solution maps pixels to the sky;
 * the way back is a cubic fitted to a grid of those points.
 */
export function frameOf(sol: Solution, width: number, height: number): Frame {
  const m = sol.map, half = Math.max(m.width, m.height) / 2
  const sky = (x: number, y: number): [number, number] => {
    // the same point in the solved image (pixel centres), then the solver's quadratic into its tangent plane
    const sx = ((x + 0.5) * m.width) / width - 0.5, sy = ((y + 0.5) * m.height) / height - 0.5
    const u = (sx - m.width / 2) / half, v = (sy - m.height / 2) / half
    const b = m.cx.length === 3 ? [1, u, v] : [1, u, v, u * u, u * v, v * v]
    return deproject(m.ra0, m.dec0, dot(b, m.cx) * m.s0, dot(b, m.cy) * m.s0)
  }
  const scale = Math.max(sol.fieldW, sol.fieldH) / 2
  const rows: number[][] = [], xs: number[] = [], ys: number[] = []
  for (let j = 0; j <= 20; j++) for (let i = 0; i <= 20; i++) {
    const x = (width * i) / 20, y = (height * j) / 20
    const [xi, eta] = project(sol.ra, sol.dec, ...sky(x, y))
    rows.push(terms(xi / scale, eta / scale, 3)); xs.push(x); ys.push(y)
  }
  const cx = lsq(rows, xs)!, cy = lsq(rows, ys)!
  const radius = (Math.hypot(sol.fieldW, sol.fieldH) / 2) * 1.1
  const pixel = (ra: number, dec: number): [number, number] | null => {
    if (separation(sol.ra, sol.dec, ra, dec) > radius) return null
    const [xi, eta] = project(sol.ra, sol.dec, ra, dec)
    const t = terms(xi / scale, eta / scale, 3)
    return [dot(t, cx), dot(t, cy)]
  }
  return { width, height, sky, pixel, area: sol.fieldW * sol.fieldH }
}

/** Tile level and faintest magnitude for a field: wide fields use bigger tiles and reach less deep. */
export function depthFor(area: number): { level: number; g: number } {
  if (area < 3) return { level: 7, g: 19 }
  if (area < 12) return { level: 6, g: 18 }
  if (area < 40) return { level: 6, g: 17 }
  if (area < 120) return { level: 5, g: 15 }
  if (area < 600) return { level: 4, g: 14 }
  return { level: 3, g: 13 }
}

export function tilesFor(f: Frame, level: number): number[] {
  const size = Math.sqrt(41253 / (12 * 4 ** level))
  const n = Math.min(400, Math.max(40, Math.ceil((Math.sqrt(f.area) * 1.6) / (size / 8))))
  const out = new Set<number>()
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const [ra, dec] = f.sky((f.width * i) / n, (f.height * j) / n)
    out.add(ang2pixNest(level, ra, dec))
  }
  return [...out]
}

/** The Gaia stars over a solved image. */
export async function fieldStars(f: Frame, progress: (text: string) => void): Promise<GaiaStar[]> {
  const { level, g } = depthFor(f.area)
  const pixels = tilesFor(f, level)
  if (pixels.length > 260) throw new Error('This field is too wide for the star diagram.')
  let done = 0
  const parts = await Promise.all(pixels.map(async (n) => {
    const stars = await gaiaTile(level, n, g)
    progress(`Gaia: ${++done} of ${pixels.length} sky tiles…`)
    return stars.filter((s) => {
      const p = f.pixel(s.ra, s.dec)
      return p !== null && p[0] >= -0.02 * f.width && p[1] >= -0.02 * f.height && p[0] <= 1.02 * f.width && p[1] <= 1.02 * f.height
    })
  }))
  return parts.flat()
}

// ---------------------------------------------------------------- matching

type P = [number, number]

function grid(pts: P[], cell: number) {
  const m = new Map<number, number[]>(), key = (x: number, y: number) => (y + 10000) * 100000 + x + 10000
  pts.forEach((p, i) => { const k = key(Math.floor(p[0] / cell), Math.floor(p[1] / cell)); const a = m.get(k); if (a) a.push(i); else m.set(k, [i]) })
  return (x: number, y: number, r: number): number => {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), n = Math.ceil(r / cell)
    let best = -1, bd = r
    for (let dy = -n; dy <= n; dy++) for (let dx = -n; dx <= n; dx++) for (const i of m.get(key(cx + dx, cy + dy)) ?? []) {
      const d = Math.hypot(pts[i][0] - x, pts[i][1] - y)
      if (d <= bd) { bd = d; best = i }
    }
    return best
  }
}

/**
 * A polynomial correction taking predicted positions onto the image's bright stars, from the centre outwards with ever
 * tighter tolerances (a solution from a few dozen stars drifts by pixels in the corners). `unit` is how many pixels
 * here make one of the solved image.
 */
export function refine(predicted: P[], bright: P[], width: number, height: number, unit: number): (x: number, y: number) => P {
  const norm = (x: number, y: number): P => [(x - width / 2) / (width / 2), (y - height / 2) / (width / 2)]
  let degree = 0, cx = [0], cy = [0]
  const apply = (x: number, y: number): P => { const [u, v] = norm(x, y), t = terms(u, v, degree); return [x + dot(t, cx), y + dot(t, cy)] }
  const near = grid(bright, 16), half = Math.hypot(width, height) / 2
  for (const [reach, tol, wanted] of [[0.25, 12, 0], [0.25, 10, 1], [0.4, 8, 2], [0.55, 7, 3], [0.75, 6, 3], [1, 5, 3], [1, 3, 4], [1, 2, 4], [1, 1.5, 4]]) {
    const pts: { u: number; v: number; dx: number; dy: number }[] = []
    for (const p of predicted) {
      if (Math.hypot(p[0] - width / 2, p[1] - height / 2) >= reach * half) continue
      const q = apply(p[0], p[1]), j = near(q[0], q[1], tol * unit)
      if (j < 0) continue
      const [u, v] = norm(p[0], p[1])
      pts.push({ u, v, dx: bright[j][0] - p[0], dy: bright[j][1] - p[1] })
    }
    let d = wanted
    while (d > 0 && pts.length < 4 * (d + 1) * (d + 2)) d--
    if (pts.length < 6) continue
    let use = pts.map(() => true), fit: [number[], number[]] | null = null
    for (let it = 0; it < 5; it++) {
      const kept = pts.filter((_, i) => use[i])
      if (kept.length < (d + 1) * (d + 2)) break
      const rows = kept.map((p) => terms(p.u, p.v, d))
      const a = lsq(rows, kept.map((p) => p.dx)), b = lsq(rows, kept.map((p) => p.dy))
      if (!a || !b) break
      fit = [a, b]
      const res = pts.map((p) => { const t = terms(p.u, p.v, d); return Math.hypot(dot(t, a) - p.dx, dot(t, b) - p.dy) })
      const limit = Math.max(3 * [...res].sort((x, y) => x - y)[res.length >> 1], 0.7)
      use = res.map((r) => r < limit)
    }
    if (fit) { degree = d; [cx, cy] = fit }
  }
  return apply
}

export interface Match {
  /** the Gaia stars that show in the image */
  stars: GaiaStar[]
  /** how many the same search finds when shifted off the stars: the expected false ones */
  chance: number
}

/** Which Gaia stars show among the image's peaks (brightest first): brightest star first, each peak claimed once. */
export function match(gaia: GaiaStar[], peaks: Star[], f: Frame, unit: number, radius = 1): Match {
  const kept: GaiaStar[] = [], predicted: P[] = []
  for (const s of [...gaia].sort((a, b) => a.g - b.g)) {
    const p = f.pixel(s.ra, s.dec)
    if (p) { kept.push(s); predicted.push(p) }
  }
  const pts = peaks.map((s) => [s.x, s.y] as P)
  const warp = refine(predicted.slice(0, 8000), pts.slice(0, 12000), f.width, f.height, unit)
  const near = grid(pts, 8)
  const places = predicted.map((p) => warp(p[0], p[1]))
  const run = (dx: number, dy: number) => {
    const taken = new Set<number>(), out: GaiaStar[] = []
    places.forEach((p, i) => {
      const x = p[0] + dx, y = p[1] + dy
      if (x < 0 || y < 0 || x >= f.width || y >= f.height) return
      const j = near(x, y, radius)
      if (j >= 0 && !taken.has(j)) { taken.add(j); out.push(kept[i]) }
    })
    return out
  }
  return { stars: run(0, 0), chance: run(23, 17).length }
}
