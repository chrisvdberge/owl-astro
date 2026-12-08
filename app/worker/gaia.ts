// Gaia DR3 stars for the Star diagram tool: one HEALPix tile per request from ESA's archive, which sends no CORS headers.
// Gaia's source_id / 2^35 is the star's level-12 pixel, so a range of ids is a patch of sky and the archive's fastest
// search. Only a tile number and a magnitude limit are accepted, so this is no open proxy.
// Used by the worker in production and by a Vite middleware in dev.

const TAP = 'https://gea.esac.esa.int/tap-server/tap/sync'
const MONTH = 30 * 24 * 3600
/** The archive returns anonymous queries at most this many rows; the app splits a tile that fills it. */
export const ROW_CAP = 50_000
/** Faintest limit per tile level: bigger tiles may not go as deep, or the archive runs out of its 60 s. */
export const maxMag = (level: number) => (level <= 3 ? 13 : level === 4 ? 15 : level === 5 ? 17 : 19)

export async function gaia(params: URLSearchParams): Promise<Response> {
  const level = Number(params.get('level')), pix = Number(params.get('pix')), g = Number(params.get('g'))
  const ok = [level, pix, g].every(Number.isInteger) && level >= 3 && level <= 9 && pix >= 0 && pix < 12 * 4 ** level && g >= 8 && g <= maxMag(level)
  if (!ok) return new Response('Bad tile', { status: 400 })
  const span = (1n << BigInt(2 * (12 - level))) * (1n << 35n)
  const query = 'SELECT ra,dec,phot_g_mean_mag,bp_rp,parallax,parallax_over_error,ruwe FROM gaiadr3.gaia_source '
    + `WHERE source_id>=${BigInt(pix) * span} AND source_id<${BigInt(pix + 1) * span} AND phot_g_mean_mag<${g}`
  let res: Response
  try {
    res = await fetch(TAP, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ REQUEST: 'doQuery', LANG: 'ADQL', FORMAT: 'csv', MAXREC: String(ROW_CAP), QUERY: query }).toString(),
      signal: AbortSignal.timeout(90_000),
    })
  } catch {
    return new Response('The Gaia archive did not answer', { status: 504 })
  }
  const text = await res.text()
  // errors come back as a VOTable document, sometimes with status 200
  if (!res.ok || !text.startsWith('ra,')) return new Response(`Gaia archive ${res.status}`, { status: 502 })
  return new Response(text, { headers: { 'content-type': 'text/csv', 'cache-control': `public, max-age=${MONTH}` } })
}
