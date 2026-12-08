import { type VercelRequest, type VercelResponse } from '@vercel/node'

interface SpotifyRecentItem {
  track: {
    name: string
    duration_ms: number
    artists: Array<{ name: string }>
    album: { name: string }
  }
  played_at: string
}

interface StoredEntry {
  ts: string
  ms_played: number
  master_metadata_track_name: string | null
  master_metadata_album_artist_name: string | null
  master_metadata_album_album_name: string | null
}

function computeTopArtists(entries: StoredEntry[]) {
  const msMap = new Map<string, number>()
  const countMap = new Map<string, number>()
  for (const e of entries) {
    const a = e.master_metadata_album_artist_name
    if (!a) continue
    msMap.set(a, (msMap.get(a) ?? 0) + e.ms_played)
    countMap.set(a, (countMap.get(a) ?? 0) + 1)
  }
  return Array.from(msMap.entries())
    .map(([artist, totalMs]) => ({
      artist,
      totalMinutes: Math.round(totalMs / 60000),
      playCount: countMap.get(artist) ?? 0,
    }))
    .sort((a, b) => b.totalMinutes - a.totalMinutes)
    .slice(0, 20)
}

function computeTopTracks(entries: StoredEntry[]) {
  const msMap = new Map<string, number>()
  const countMap = new Map<string, number>()
  const artistMap = new Map<string, string>()
  for (const e of entries) {
    const key = `${e.master_metadata_track_name}|||${e.master_metadata_album_artist_name}`
    msMap.set(key, (msMap.get(key) ?? 0) + e.ms_played)
    countMap.set(key, (countMap.get(key) ?? 0) + 1)
    if (!artistMap.has(key)) {
      artistMap.set(key, e.master_metadata_album_artist_name ?? '不明')
    }
  }
  return Array.from(msMap.entries())
    .map(([key, totalMs]) => ({
      track: key.split('|||')[0] ?? '不明',
      artist: artistMap.get(key) ?? '不明',
      totalMinutes: Math.round(totalMs / 60000),
      playCount: countMap.get(key) ?? 0,
    }))
    .sort((a, b) => b.totalMinutes - a.totalMinutes)
    .slice(0, 20)
}

class SupabaseRest {
  private base: string
  private headers: Record<string, string>

  constructor(url: string, serviceKey: string) {
    this.base = `${url}/rest/v1`
    this.headers = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
    }
  }

  async getEntries(userId: string): Promise<StoredEntry[]> {
    const res = await fetch(
      `${this.base}/history_snapshots?user_id=eq.${encodeURIComponent(userId)}&select=entries`,
      { headers: this.headers }
    )
    if (!res.ok) return []
    const rows = (await res.json()) as Array<{ entries: StoredEntry[] | null }>
    return rows[0]?.entries ?? []
  }

  async upsertEntries(userId: string, entries: StoredEntry[]): Promise<void> {
    const sorted = [...entries].sort((a, b) => a.ts.localeCompare(b.ts))
    const dateRange = {
      from: sorted.length > 0 ? sorted[0].ts.slice(0, 10) : '',
      to: sorted.length > 0 ? sorted[sorted.length - 1].ts.slice(0, 10) : '',
    }
    await fetch(`${this.base}/history_snapshots`, {
      method: 'POST',
      headers: { ...this.headers, Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({
        user_id: userId,
        top_artists: computeTopArtists(sorted),
        top_tracks: computeTopTracks(sorted),
        date_range: dateRange,
        total_entries: sorted.length,
        entries: sorted,
        uploaded_at: new Date().toISOString(),
      }),
    })
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const supabaseUrl = process.env.SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({ error: 'missing_env' })
  }

  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' })

  const prefixedToken = auth.slice(7)
  const colonIdx = prefixedToken.indexOf(':')
  if (colonIdx === -1) return res.status(401).json({ error: 'Invalid token format' })

  const provider = prefixedToken.slice(0, colonIdx)
  const accessToken = prefixedToken.slice(colonIdx + 1)

  if (provider !== 'spotify') {
    return res.status(200).json({ added: 0, total: 0, skipped: 'google_unsupported' })
  }

  try {
    // Verify token and get user ID
    const meRes = await fetch('https://api.spotify.com/v1/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!meRes.ok) return res.status(401).json({ error: 'Invalid Spotify token' })
    const me = (await meRes.json()) as { id: string }
    const userId = `spotify_${me.id}`

    // Fetch recently played (requires user-read-recently-played scope)
    const recentRes = await fetch(
      'https://api.spotify.com/v1/me/player/recently-played?limit=50',
      { headers: { Authorization: `Bearer ${accessToken}` } }
    )
    if (!recentRes.ok) {
      // Scope missing — not an error, just skip
      return res.status(200).json({ added: 0, total: 0, skipped: 'scope_missing' })
    }

    const recentData = (await recentRes.json()) as { items: SpotifyRecentItem[] }
    const newEntries: StoredEntry[] = recentData.items
      .filter(item => item.track?.name && item.track?.artists?.[0]?.name && item.track.duration_ms > 5000)
      .map(item => ({
        ts: item.played_at,
        ms_played: item.track.duration_ms,
        master_metadata_track_name: item.track.name,
        master_metadata_album_artist_name: item.track.artists[0].name,
        master_metadata_album_album_name: item.track.album.name,
      }))

    const db = new SupabaseRest(supabaseUrl, supabaseKey)
    const existing = await db.getEntries(userId)

    // Dedup by ts (normalize to seconds to match GDPR export format)
    const existingTsSet = new Set(existing.map(e => e.ts.slice(0, 19)))
    const added = newEntries.filter(e => !existingTsSet.has(e.ts.slice(0, 19)))

    if (added.length === 0) {
      return res.status(200).json({ added: 0, total: existing.length })
    }

    const merged = [...existing, ...added]
    await db.upsertEntries(userId, merged)

    return res.status(200).json({ added: added.length, total: merged.length })
  } catch (e) {
    return res.status(500).json({ error: 'internal', detail: e instanceof Error ? e.message : String(e) })
  }
}
