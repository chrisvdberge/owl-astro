import { detectStars, gaiaCone, solve, type Hint, type Solution } from './platesolve'
import { fieldStars, frameOf, gaiaArchiveCone, lightYears, match, absoluteMag, plottable } from './stardiagram'

export interface Request {
  /** the image scaled for solving, and the same image as large as it is measured */
  small: { width: number; height: number; data: ArrayBuffer }
  large: { width: number; height: number; data: ArrayBuffer }
  scale: number; scaleTol: number; hints: Hint[]
}
export interface Result {
  solution: Solution
  matched: number; chance: number
  /** BP − RP and absolute G of every star with a reliable distance */
  color: Float32Array; mag: Float32Array
  medianLy: number
}
export type Message = { progress: string } | { error: string } | { result: Result }

/** The CDS tiles when they answer, else Gaia from ESA's archive (slower the first time). */
let cdsDown = false
const timed: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(12_000) })
async function cone(ra: number, dec: number, radius: number, density: number) {
  if (!cdsDown) {
    try { return await gaiaCone(ra, dec, radius, density, timed) } catch { cdsDown = true }
  }
  return gaiaArchiveCone(ra, dec, radius, density)
}

const post = (m: Message, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer)

/** Solves an image, finds which Gaia stars show in it and hands back their colours and absolute magnitudes. */
self.onmessage = async (e: MessageEvent<Request>) => {
  const { small, large, scale, scaleTol, hints } = e.data
  const progress = (text: string) => post({ progress: text })
  try {
    progress('Finding stars…')
    const image = (i: Request['small']) => ({ width: i.width, height: i.height, data: new Uint8ClampedArray(i.data) })
    const stars = detectStars(image(small))
    if (stars.length < 12) throw new Error(`Only ${stars.length} stars found: the solver needs a stretched image with stars in it.`)
    const solution = await solve({ width: small.width, height: small.height, stars, scale, scaleTol }, hints, cone, progress)
    if (!solution) throw new Error('No match there. Check the target and the setup; for a cropped image, type the width of the field instead.')
    const frame = frameOf(solution, large.width, large.height)
    const gaia = await fieldStars(frame, progress)
    progress('Matching Gaia stars to your image…')
    const peaks = detectStars(image(large), 250_000, 3)
    const { stars: found, chance } = match(gaia, peaks, frame, large.width / small.width)
    const good = found.filter(plottable)
    if (found.length < 30 || found.length <= 2 * chance) throw new Error('The stars in the image could not be lined up with Gaia’s.')
    const color = Float32Array.from(good, (s) => s.color), mag = Float32Array.from(good, absoluteMag)
    const ly = good.map(lightYears).sort((a, b) => a - b)
    post({ result: { solution, matched: found.length, chance, color, mag, medianLy: ly[ly.length >> 1] ?? 0 } }, [color.buffer, mag.buffer])
  } catch (err) {
    post({ error: err instanceof Error ? err.message : String(err) })
  }
}
