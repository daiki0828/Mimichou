import { type VercelRequest, type VercelResponse } from '@vercel/node'
import jwt from 'jsonwebtoken'
import { createHash } from 'crypto'

interface AppleMusicTrack {
  id: string
  type: string
  attributes: {
    name: string
    artistName: string
    albumName: string
    durationInMillis: number
  }
}

interface StoredEntry {
  ts: string
  ms_played: number
  master_metadata_track_name: string | null
  master_metadata_album_artist_name: string | null
  master_metadata_album_album_name: string | null
}

function generateDeveloperToken(teamId: string, keyId: string, privateKey: string): string {
  const normalizedKey = privateKey.replace(/\\n/g, '\n')
  return jwt.sign({ iss: teamId }, normalizedKey, {
    algorithm: 'ES256',
    expiresIn: '180d',
    keyid: keyId,
  })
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
    .map(([artist, totalMs]) => ({ artist, totalMinutes: Math.round(totalMs / 60000), playCount: countMap.get(artist) ?? 0 }))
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
    if (!artistMap.has(key)) artistMap.set(key, e.master_metadata_album_artist_name ?? '不明')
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
    this.headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' }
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
  const teamId = process.env.APPLE_TEAM_ID
  const keyId = process.env.APPLE_MUSIC_KEY_ID
  const privateKey = process.env.APPLE_MUSIC_PRIVATE_KEY

  if (!supabaseUrl || !supabaseKey || !teamId || !keyId || !privateKey) {
    return res.status(500).json({ error: 'missing_env' })
  }

  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' })

  const prefixedToken = auth.slice(7)
  const colonIdx = prefixedToken.indexOf(':')
  if (colonIdx === -1) return res.status(401).json({ error: 'Invalid token format' })

  const provider = prefixedToken.slice(0, colonIdx)
  const musicUserToken = prefixedToken.slice(colonIdx + 1)

  if (provider !== 'apple') {
    return res.status(200).json({ added: 0, total: 0, skipped: 'unsupported_provider' })
  }

  try {
    const developerToken = generateDeveloperToken(teamId, keyId, privateKey)

    // Fetch recently played tracks
    const recentRes = await fetch(
      'https://api.music.apple.com/v1/me/recent/played/tracks?limit=25',
      {
        headers: {
          Authorization: `Bearer ${developerToken}`,
          'Music-User-Token': musicUserToken,
        },
      }
    )
    if (!recentRes.ok) {
      return res.status(401).json({ error: 'Invalid Apple Music token' })
    }

    const recentData = (await recentRes.json()) as { data: AppleMusicTrack[] }
    const now = new Date().toISOString()

    // Apple Music API doesn't provide played_at timestamps — use current time
    const newEntries: StoredEntry[] = recentData.data
      .filter(item => item.attributes?.name && item.attributes?.artistName)
      .map(item => ({
        ts: now,
        ms_played: item.attributes.durationInMillis || 210000,
        master_metadata_track_name: item.attributes.name,
        master_metadata_album_artist_name: item.attributes.artistName,
        master_metadata_album_album_name: item.attributes.albumName || null,
      }))

    // User ID: stable hash of music user token
    const userId = 'apple_' + createHash('sha256').update(musicUserToken).digest('hex').slice(0, 16)

    const db = new SupabaseRest(supabaseUrl, supabaseKey)
    const existing = await db.getEntries(userId)

    // Dedup: skip tracks already added within the last 24 hours (by name+artist)
    const oneDayAgo = new Date(Date.now() - 86400000).toISOString()
    const recentTrackSet = new Set(
      existing
        .filter(e => e.ts >= oneDayAgo)
        .map(e => `${e.master_metadata_track_name}|||${e.master_metadata_album_artist_name}`)
    )
    const added = newEntries.filter(
      e => !recentTrackSet.has(`${e.master_metadata_track_name}|||${e.master_metadata_album_artist_name}`)
    )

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
