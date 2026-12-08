import { useEffect, useMemo, useRef, useState } from 'react'
import { extraObject, guessTarget, type CatObject } from '../lib/catalog'
import { gearDefaultFirst, gearName, setupLabel, type GearItem } from '../lib/gear'
import { CAMERAS, PRESETS, compute } from '../lib/optics'
import type { Hint } from '../lib/platesolve'
import { otherGear } from '../lib/reviewSetup'
import { Link } from '../lib/router'
import type { Message, Request, Result } from '../lib/stardiagram.worker'
import { drawDiagram } from '../lib/stardiagramDraw'
import type { useStore } from '../lib/store'
import TargetPicker from './TargetPicker'

type Store = ReturnType<typeof useStore>
/** Solved at this size (longest side), measured at up to the other: faint stars need the pixels. */
const SOLVE_SIDE = 2000
const MEASURE_SIDE = 6000

async function pixels(bmp: ImageBitmap, side: number) {
  const k = Math.min(1, side / Math.max(bmp.width, bmp.height))
  const cv = document.createElement('canvas')
  cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k)
  const ctx = cv.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(bmp, 0, 0, cv.width, cv.height)
  return { width: cv.width, height: cv.height, data: ctx.getImageData(0, 0, cv.width, cv.height).data.buffer as ArrayBuffer }
}

/**
 * Star diagram: plate solve an image in the browser, find which Gaia stars show in it and plot them by colour and true
 * brightness (a Hertzsprung–Russell diagram). Needs a rough position and a rough scale, like Mosaic check.
 */
export default function StarDiagramTool({ store, catalog }: { store: Store; catalog: CatObject[] }) {
  const gears = useMemo(() => gearDefaultFirst(store.settings), [store.settings])
  const units = useMemo((): GearItem[] => PRESETS.filter((p) => p.id !== 'custom').map((p) => ({ id: `unit:${p.id}`, presetId: p.id, optics: p.optics })), [])
  const [setupId, setSetupId] = useState(() => gears[0]?.id ?? 'width')
  const [lens, setLens] = useState<{ fl?: number; cameraId?: string }>({})
  const [width, setWidth] = useState<number>()
  const gear = setupId === 'lens' ? otherGear({ apertureMm: (lens.fl ?? 0) / 4, focalLengthMm: lens.fl, cameraId: lens.cameraId }) ?? undefined
    : gears.find((g) => g.id === setupId) ?? units.find((g) => g.id === setupId)
  /** the long side of the image on the sky (deg) */
  const fieldLong = useMemo(() => {
    if (setupId === 'width') return width ?? 0
    if (!gear) return 0
    const r = compute(gear.optics, 3)
    return Math.max(r.fovW, r.fovH)
  }, [gear, setupId, width])
  const [targetId, setTargetId] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [progress, setProgress] = useState('')
  const [err, setErr] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [drag, setDrag] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const worker = useRef<Worker | null>(null)
  useEffect(() => () => worker.current?.terminate(), [])

  const byId = useMemo(() => new Map(catalog.map((o) => [o.id, o])), [catalog])
  const mine = useMemo(() => store.wishlist.flatMap((w) => { const o = byId.get(w.id) ?? extraObject(w); return o ? [o] : [] }), [store.wishlist, byId])
  const objectOf = (id?: string) => (id ? byId.get(id) ?? mine.find((o) => o.id === id) : undefined)
  const target = objectOf(targetId)

  const stop = () => { worker.current?.terminate(); worker.current = null; setProgress('') }

  const choose = (f: File | undefined) => {
    if (!f) return
    stop(); setErr(''); setResult(null); setFile(f)
    const guess = guessTarget(catalog, f.name)
    if (guess) setTargetId(guess.id)
  }

  const make = async () => {
    if (!file) return
    setErr(''); setResult(null); stop()
    if (!fieldLong) { setErr('Choose the setup, or type how wide the image is, so the solver knows the scale.'); return }
    if (!target) { setErr('Pick the target (or name the file after it) so the solver knows where to look.'); return }
    setProgress('Reading the image…')
    let bmp: ImageBitmap
    try { bmp = await createImageBitmap(file) } catch { setProgress(''); setErr('This browser can\'t open that file. Export a JPEG or PNG.'); return }
    try {
      const small = await pixels(bmp, SOLVE_SIDE), large = await pixels(bmp, MEASURE_SIDE)
      bmp.close()
      const scale = fieldLong / Math.max(small.width, small.height)
      const diag = Math.hypot(small.width, small.height) * scale
      const hints: Hint[] = [{ ra: target.ra, dec: target.dec, radius: 1.5 * diag + 0.5 }]
      const w = new Worker(new URL('../lib/stardiagram.worker.ts', import.meta.url), { type: 'module' })
      worker.current = w
      w.onmessage = (e: MessageEvent<Message>) => {
        const m = e.data
        if ('progress' in m) { setProgress(m.progress); return }
        stop()
        if ('error' in m) setErr(m.error); else setResult(m.result)
      }
      w.onerror = (e) => { stop(); setErr(e.message || 'The solver stopped (a very large image can run out of memory).') }
      const request: Request = { small, large, scale, scaleTol: 0.2, hints }
      w.postMessage(request, [small.data, large.data])
    } catch (e) { setProgress(''); setErr(e instanceof Error ? e.message : String(e)) }
  }

  const name = file?.name.replace(/\.[a-z0-9]+$/i, '') ?? ''
  useEffect(() => {
    if (!result || !canvas.current) return
    drawDiagram(canvas.current, result.color, result.mag, name, `${result.color.length.toLocaleString()} of ${result.matched.toLocaleString()} stars found in the image have a reliable distance`)
  }, [result]) // eslint-disable-line react-hooks/exhaustive-deps

  const save = () => canvas.current?.toBlob((blob) => {
    if (!blob) return
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${name}_star-diagram.png`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }, 'image/png')

  return (
    <div className="insp">
      <div className="ch wrap"><h2 className="th">Star diagram <small>plate solve · Gaia · Hertzsprung–Russell</small></h2></div>
      <p className="note">Drop one of your images (JPEG, PNG or WebP, stretched, with its stars) to plot the stars in it by colour and true brightness. It is solved and measured in your browser and never uploaded; only the numbers of the sky tiles it covers are asked for, to get their Gaia stars. The solver needs to know roughly where (the target) and how wide (the setup).</p>

      <div className="rvform"><div>
        <label><small>Setup</small><select value={setupId} onChange={(e) => setSetupId(e.target.value)}>
          <option value="width">Type the width of the image on the sky…</option>
          <option value="lens">Lens or scope: type the focal length…</option>
          {gears.length > 0 && <optgroup label="My gear">{gears.map((g) => <option key={g.id} value={g.id}>{gearName(g)}</option>)}</optgroup>}
          <optgroup label="Smart telescopes">{units.map((g) => <option key={g.id} value={g.id}>{setupLabel(g.optics, g.presetId)}</option>)}</optgroup>
        </select></label>
        {setupId === 'width' && <label><small>Long side (degrees)</small><input type="number" min={0.1} step={0.1} value={width ?? ''} onChange={(e) => setWidth(e.target.value ? +e.target.value : undefined)} placeholder="e.g. 2.5" /></label>}
        {setupId === 'lens' && <>
          <label><small>Focal length (mm)</small><input type="number" min={1} value={lens.fl ?? ''} onChange={(e) => setLens((l) => ({ ...l, fl: e.target.value ? +e.target.value : undefined }))} placeholder="e.g. 135" /></label>
          <label><small>Camera</small><select value={lens.cameraId ?? ''} onChange={(e) => setLens((l) => ({ ...l, cameraId: e.target.value || undefined }))}>
            <option value="">Choose…</option>{CAMERAS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select></label>
        </>}
        <label><small>Target</small><TargetPicker catalog={catalog} mine={mine} value={targetId} objectOf={(id) => objectOf(id)} onChange={setTargetId} /></label>
        {setupId !== 'width' && gear && <p className="note">{fieldLong.toFixed(2)}° on the long side of the full frame; for a cropped image, type its width instead{gears.length ? '' : <> · add your gear in <Link to="/account/gear">My gear</Link></>}</p>}
      </div></div>

      <div className={`idrop ${drag ? 'over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDrag(true) }} onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); choose(e.dataTransfer.files[0]) }}
        onClick={() => input.current?.click()}>
        <input ref={input} type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = '' }} />
        {file ? `${file.name} · click or drop to choose another` : 'Drop an image here, or click to choose'}
      </div>

      {file && <p className="sdbar">
        {progress ? <><button onClick={stop}>Stop</button> <span className="note">{progress}</span></>
          : <button onClick={make}>{result ? 'Make it again' : 'Make the diagram'}</button>}
        {result && <button onClick={save}>Save PNG</button>}
      </p>}
      {err && <p className="nmsg">{err}</p>}

      {result && <>
        <canvas ref={canvas} className="sdplot" aria-label={`Colour–magnitude diagram of ${result.color.length} stars`} />
        <p className="note">{result.matched.toLocaleString()} Gaia stars found in the image, {result.color.length.toLocaleString()} with a reliable distance (known to 10%) · typical distance {Math.round(result.medianLy).toLocaleString()} light years · about {Math.round((result.chance / result.matched) * 100)}% of the matches may be chance · field {result.solution.fieldW.toFixed(2)}° × {result.solution.fieldH.toFixed(2)}°</p>
        <p className="note">Each star sits by its colour (blue and hot on the left, red and cool on the right) and its true brightness (bright at the top). The diagonal band is the main sequence, where stars spend most of their lives; the clump and branch above it are giants. Interstellar dust reddens and dims distant stars, and is not corrected for.</p>
      </>}
    </div>
  )
}
