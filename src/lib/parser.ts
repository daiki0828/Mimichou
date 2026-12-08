export interface SpotifyEntry {
  ts: string
  ms_played: number
  master_metadata_track_name: string | null
  master_metadata_album_artist_name: string | null
  master_metadata_album_album_name: string | null
}

export interface ArtistStats {
  artist: string
  totalMs: number
  totalMinutes: number
  playCount: number
}

export interface TrackStats {
  track: string
  artist: string
  album: string
  totalMs: number
  totalMinutes: number
  playCount: number
}

export interface HourlyStats {
  hour: number
  playCount: number
  totalMs: number
}

export interface DayStats {
  day: string
  dayIndex: number
  playCount: number
  totalMs: number
}

export interface YearArtist {
  year: number
  artist: string
  totalMs: number
  totalMinutes: number
}

export interface NostalgicArtist {
  artist: string
  preMs: number
  preMinutes: number
  lastYear: number
}

export interface ParsedData {
  entries: SpotifyEntry[]
  topArtists: ArtistStats[]
  topTracks: TrackStats[]
  hourlyStats: HourlyStats[]
  dayStats: DayStats[]
  topArtistPerYear: YearArtist[]
  nostalgicArtists: NostalgicArtist[]
  totalEntries: number
  dateRange: { from: string; to: string }
}

const DAY_NAMES = ['日', '月', '火', '水', '木', '金', '土']
const DEFAULT_DURATION_MS = 210000 // 3.5 minutes default for services without duration

// ---- CSV Parser ----

function parseCSVLine(line: string): string[] {
  const result: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current)
      current = ''
    } else {
      current += char
    }
  }
  result.push(current)
  return result
}

function parseCSV(content: string): Array<Record<string, string>> {
  const lines = content.split(/\r?\n/).filter(l => l.trim())
  if (lines.length < 2) return []
  const headers = parseCSVLine(lines[0]).map(h => h.trim().replace(/^﻿/, ''))
  return lines.slice(1).map(line => {
    const values = parseCSVLine(line)
    const row: Record<string, string> = {}
    headers.forEach((h, i) => { row[h] = (values[i] ?? '').trim() })
    return row
  }).filter(row => Object.values(row).some(v => v))
}

// ---- Timestamp normalization ----

function normalizeTimestamp(ts: string): string {
  if (!ts) return ''
  // "YYYY-MM-DD HH:MM:SS" → ISO
  let normalized = ts.replace(' ', 'T')
  if (!normalized.endsWith('Z') && !normalized.includes('+') && normalized.includes('T')) {
    normalized += 'Z'
  }
  return normalized
}

function durationStringToMs(dur: string): number {
  // "M:SS" or "H:MM:SS"
  const parts = dur.split(':').map(Number)
  if (parts.length === 2) return ((parts[0] ?? 0) * 60 + (parts[1] ?? 0)) * 1000
  if (parts.length === 3) return ((parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0)) * 1000
  return DEFAULT_DURATION_MS
}

// ---- Format detection ----

type ServiceFormat = 'spotify' | 'apple_music' | 'youtube_music' | 'amazon_music' | 'deezer' | 'tidal' | 'unknown'

function detectFormat(filename: string, content: string): ServiceFormat {
  const lower = filename.toLowerCase()

  // Filename hints
  if (lower.includes('streaming_history')) return 'spotify'
  if (lower.includes('apple music') || lower.includes('apple_music')) return 'apple_music'
  if (lower.includes('watch-history') || lower.includes('watch_history')) return 'youtube_music'
  if (lower.includes('deezer')) return 'deezer'
  if (lower.includes('tidal')) return 'tidal'
  if (lower.includes('amazon') && (lower.includes('music') || lower.includes('digital'))) return 'amazon_music'

  // CSV header hints
  if (lower.endsWith('.csv')) {
    const firstLine = content.split('\n')[0] ?? ''
    if (firstLine.includes('Apple Id Number') || firstLine.includes('Play Duration Milliseconds') || firstLine.includes('Event End Timestamp')) return 'apple_music'
    if (firstLine.includes('Song_title')) return 'deezer'
    if (firstLine.includes('trackTitle') || (firstLine.includes('Title') && firstLine.includes('Duration') && firstLine.includes('Artist'))) return 'tidal'
    if (firstLine.includes('asin') || firstLine.includes('artistName')) return 'amazon_music'
    return 'unknown'
  }

  // JSON content hints
  try {
    const parsed = JSON.parse(content)
    if (!Array.isArray(parsed) || parsed.length === 0) return 'unknown'
    const first = parsed[0] as Record<string, unknown>

    if ('master_metadata_track_name' in first || 'spotify_track_uri' in first) return 'spotify'
    if ('header' in first && typeof first.header === 'string' && first.header.includes('YouTube')) return 'youtube_music'
    if ('products' in first && Array.isArray(first.products) && (first.products as string[]).some(p => p.includes('YouTube'))) return 'youtube_music'
    if ('Song_title' in first || 'song_title' in first) return 'deezer'
    if ('asin' in first || ('artistName' in first && 'playDate' in first)) return 'amazon_music'
    if ('trackTitle' in first || ('title' in first && 'artistName' in first && 'albumTitle' in first)) return 'tidal'
    if ('Display Name' in first || ('Event End Timestamp' in first && 'Play Duration Milliseconds' in first)) return 'apple_music'
  } catch { /* not JSON */ }

  return 'unknown'
}

// ---- Service-specific parsers ----

function parseSpotify(content: string): SpotifyEntry[] {
  const parsed = JSON.parse(content)
  if (!Array.isArray(parsed)) return []
  return parsed as SpotifyEntry[]
}

function parseAppleMusicCSV(content: string): SpotifyEntry[] {
  const rows = parseCSV(content)
  return rows.flatMap(row => {
    const track = row['Display Name'] ?? row['Song Name'] ?? row['Title'] ?? ''
    const artist = row['Artist Name'] ?? row['Artist'] ?? ''
    const album = row['Album Name'] ?? row['Album'] ?? ''
    const tsRaw = row['Event End Timestamp'] ?? row['Event Start Timestamp'] ?? row['Date Played'] ?? ''
    const playMs = parseInt(row['Play Duration Milliseconds'] ?? row['Duration Milliseconds'] ?? '0')

    if (!track || !artist || !tsRaw) return []
    if (playMs > 0 && playMs < 5000) return [] // too short

    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: playMs > 5000 ? playMs : DEFAULT_DURATION_MS,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

function parseAppleMusicJSON(parsed: unknown[]): SpotifyEntry[] {
  return parsed.flatMap(item => {
    const r = item as Record<string, unknown>
    const track = String(r['itemDescription'] ?? r['name'] ?? r['title'] ?? '')
    const artist = String(r['artistName'] ?? r['artist'] ?? '')
    const album = String(r['collectionDescription'] ?? r['albumName'] ?? '')
    const tsRaw = String(r['endPositionDate'] ?? r['playbackDate'] ?? r['dateAdded'] ?? '')
    const playMs = Number(r['playDurationMilliseconds'] ?? r['playDuration'] ?? 0)

    if (!track || !artist || !tsRaw) return []
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: playMs > 5000 ? playMs : DEFAULT_DURATION_MS,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

function parseYouTubeMusic(parsed: unknown[]): SpotifyEntry[] {
  return parsed.flatMap(item => {
    const r = item as Record<string, unknown>
    const isYTMusic =
      (typeof r['header'] === 'string' && r['header'].includes('YouTube')) ||
      (Array.isArray(r['products']) && (r['products'] as string[]).some(p => p.includes('YouTube')))
    if (!isYTMusic) return []

    // title: sometimes prefixed with "視聴しました " or "Watched "
    let title = String(r['title'] ?? '')
    title = title.replace(/^(Watched|視聴しました)\s+/i, '')

    const subtitles = r['subtitles'] as Array<{ name: string }> | undefined
    const artist = subtitles?.[0]?.name ?? null
    const tsRaw = String(r['time'] ?? '')

    if (!title || !tsRaw) return []
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: DEFAULT_DURATION_MS,
      master_metadata_track_name: title,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: null,
    }]
  })
}

function parseDeezerJSON(parsed: unknown[]): SpotifyEntry[] {
  return parsed.flatMap(item => {
    const r = item as Record<string, unknown>
    const track = String(r['Song_title'] ?? r['song_title'] ?? r['title'] ?? '')
    const artist = String(r['Artist'] ?? r['artist'] ?? '')
    const album = String(r['Album'] ?? r['album'] ?? '')
    const tsRaw = String(r['Date_played'] ?? r['date_played'] ?? r['timestamp'] ?? '')

    if (!track || !artist || !tsRaw) return []
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: DEFAULT_DURATION_MS,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

function parseDeezerCSV(content: string): SpotifyEntry[] {
  const rows = parseCSV(content)
  return rows.flatMap(row => {
    const track = row['Song_title'] ?? row['Title'] ?? ''
    const artist = row['Artist'] ?? ''
    const album = row['Album'] ?? ''
    const tsRaw = row['Date_played'] ?? row['Date'] ?? ''

    if (!track || !artist || !tsRaw) return []
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: DEFAULT_DURATION_MS,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

function parseAmazonMusicJSON(parsed: unknown[]): SpotifyEntry[] {
  return parsed.flatMap(item => {
    const r = item as Record<string, unknown>
    const track = String(r['title'] ?? r['trackTitle'] ?? r['songTitle'] ?? r['songName'] ?? '')
    const artist = String(r['artistName'] ?? r['artist'] ?? '')
    const album = String(r['albumName'] ?? r['album'] ?? '')
    const tsRaw = String(r['playDate'] ?? r['endTimestamp'] ?? r['startTimestamp'] ?? r['dateAdded'] ?? '')
    const playMs = Number(r['play_duration_ms'] ?? r['playDurationMs'] ?? 0)
    const playSec = Number(r['play_duration_seconds'] ?? r['playDurationSeconds'] ?? 0)

    if (!track || !artist || !tsRaw) return []
    const ms = playMs > 5000 ? playMs : playSec > 5 ? playSec * 1000 : DEFAULT_DURATION_MS
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: ms,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

function parseAmazonMusicCSV(content: string): SpotifyEntry[] {
  const rows = parseCSV(content)
  return rows.flatMap(row => {
    const track = row['title'] ?? row['Title'] ?? row['songName'] ?? row['Song'] ?? ''
    const artist = row['artistName'] ?? row['Artist'] ?? ''
    const album = row['albumName'] ?? row['Album'] ?? ''
    const tsRaw = row['playDate'] ?? row['Date'] ?? row['timestamp'] ?? ''
    const playSec = parseFloat(row['play_duration_seconds'] ?? row['Duration (seconds)'] ?? '0')

    if (!track || !artist || !tsRaw) return []
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: playSec > 5 ? playSec * 1000 : DEFAULT_DURATION_MS,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

function parseTidalJSON(parsed: unknown[]): SpotifyEntry[] {
  return parsed.flatMap(item => {
    const r = item as Record<string, unknown>
    const track = String(r['trackTitle'] ?? r['title'] ?? r['name'] ?? '')
    const artist = String(r['artistName'] ?? r['artist'] ?? '')
    const album = String(r['albumTitle'] ?? r['album'] ?? '')
    const tsRaw = String(r['startTimestamp'] ?? r['endTimestamp'] ?? r['timestamp'] ?? r['dateAdded'] ?? '')
    const durRaw = r['duration']
    let ms = DEFAULT_DURATION_MS
    if (typeof durRaw === 'number') {
      ms = durRaw > 10000 ? durRaw : durRaw * 1000
    } else if (typeof durRaw === 'string' && durRaw.includes(':')) {
      ms = durationStringToMs(durRaw)
    }

    if (!track || !artist || !tsRaw) return []
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: ms > 5000 ? ms : DEFAULT_DURATION_MS,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

function parseTidalCSV(content: string): SpotifyEntry[] {
  const rows = parseCSV(content)
  return rows.flatMap(row => {
    const track = row['Title'] ?? row['Track'] ?? row['trackTitle'] ?? ''
    const artist = row['Artist'] ?? row['artistName'] ?? ''
    const album = row['Album'] ?? row['albumTitle'] ?? ''
    const tsRaw = row['Start Time'] ?? row['End Time'] ?? row['Date'] ?? row['timestamp'] ?? ''
    const durRaw = row['Duration'] ?? ''

    if (!track || !artist || !tsRaw) return []
    const ms = durRaw.includes(':') ? durationStringToMs(durRaw) : DEFAULT_DURATION_MS
    return [{
      ts: normalizeTimestamp(tsRaw),
      ms_played: ms > 5000 ? ms : DEFAULT_DURATION_MS,
      master_metadata_track_name: track,
      master_metadata_album_artist_name: artist,
      master_metadata_album_album_name: album || null,
    }]
  })
}

// ---- Main parser ----

export function computeStatsFromEntries(validEntries: SpotifyEntry[]): ParsedData {
  const dateRange = {
    from: validEntries.length > 0 ? validEntries[0].ts.slice(0, 10) : '',
    to: validEntries.length > 0 ? validEntries[validEntries.length - 1].ts.slice(0, 10) : ''
  }

  // --- Top Artists ---
  const artistMap = new Map<string, ArtistStats>()
  for (const e of validEntries) {
    const artist = e.master_metadata_album_artist_name!
    const existing = artistMap.get(artist)
    if (existing) {
      existing.totalMs += e.ms_played
      existing.playCount++
    } else {
      artistMap.set(artist, { artist, totalMs: e.ms_played, totalMinutes: 0, playCount: 1 })
    }
  }
  const topArtists = Array.from(artistMap.values())
    .map((a) => ({ ...a, totalMinutes: Math.round(a.totalMs / 60000) }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 20)

  // --- Top Tracks ---
  const trackMap = new Map<string, TrackStats>()
  for (const e of validEntries) {
    const key = `${e.master_metadata_track_name}|||${e.master_metadata_album_artist_name}`
    const existing = trackMap.get(key)
    if (existing) {
      existing.totalMs += e.ms_played
      existing.playCount++
    } else {
      trackMap.set(key, {
        track: e.master_metadata_track_name || '不明',
        artist: e.master_metadata_album_artist_name || '不明',
        album: e.master_metadata_album_album_name || '不明',
        totalMs: e.ms_played,
        totalMinutes: 0,
        playCount: 1
      })
    }
  }
  const topTracks = Array.from(trackMap.values())
    .map((t) => ({ ...t, totalMinutes: Math.round(t.totalMs / 60000) }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 20)

  // --- Hourly Stats ---
  const hourMap = new Map<number, HourlyStats>()
  for (let h = 0; h < 24; h++) {
    hourMap.set(h, { hour: h, playCount: 0, totalMs: 0 })
  }
  for (const e of validEntries) {
    const hour = new Date(e.ts).getHours()
    const stat = hourMap.get(hour)!
    stat.playCount++
    stat.totalMs += e.ms_played
  }
  const hourlyStats = Array.from(hourMap.values()).sort((a, b) => a.hour - b.hour)

  // --- Day of Week Stats ---
  const dayMap = new Map<number, DayStats>()
  for (let d = 0; d < 7; d++) {
    dayMap.set(d, { day: DAY_NAMES[d], dayIndex: d, playCount: 0, totalMs: 0 })
  }
  for (const e of validEntries) {
    const day = new Date(e.ts).getDay()
    const stat = dayMap.get(day)!
    stat.playCount++
    stat.totalMs += e.ms_played
  }
  const dayStats = Array.from(dayMap.values()).sort((a, b) => a.dayIndex - b.dayIndex)

  // --- Top Artist Per Year ---
  const yearArtistMap = new Map<string, { totalMs: number; playCount: number }>()
  for (const e of validEntries) {
    const year = new Date(e.ts).getFullYear()
    const artist = e.master_metadata_album_artist_name!
    const key = `${year}|||${artist}`
    const existing = yearArtistMap.get(key)
    if (existing) {
      existing.totalMs += e.ms_played
      existing.playCount++
    } else {
      yearArtistMap.set(key, { totalMs: e.ms_played, playCount: 1 })
    }
  }

  const yearTopMap = new Map<number, YearArtist>()
  for (const [key, stats] of yearArtistMap.entries()) {
    const [yearStr, artist] = key.split('|||')
    const year = parseInt(yearStr)
    const existing = yearTopMap.get(year)
    if (!existing || stats.totalMs > existing.totalMs) {
      yearTopMap.set(year, {
        year,
        artist,
        totalMs: stats.totalMs,
        totalMinutes: Math.round(stats.totalMs / 60000)
      })
    }
  }
  const topArtistPerYear = Array.from(yearTopMap.values()).sort((a, b) => b.year - a.year)

  // --- Nostalgic Artists ---
  const artistYearMap = new Map<string, Map<number, number>>()
  for (const e of validEntries) {
    const year = new Date(e.ts).getFullYear()
    const artist = e.master_metadata_album_artist_name!
    if (!artistYearMap.has(artist)) {
      artistYearMap.set(artist, new Map())
    }
    const yearMap = artistYearMap.get(artist)!
    yearMap.set(year, (yearMap.get(year) || 0) + e.ms_played)
  }

  const nostalgicArtists: NostalgicArtist[] = []
  for (const [artist, yearData] of artistYearMap.entries()) {
    let preMs = 0
    let hasPost2024 = false
    let lastYear = 0

    for (const [year, ms] of yearData.entries()) {
      if (year <= 2023) {
        preMs += ms
        if (year > lastYear) lastYear = year
      } else if (year >= 2025) {
        hasPost2024 = true
      }
    }

    if (preMs > 3600000 && !hasPost2024 && lastYear > 0) {
      nostalgicArtists.push({
        artist,
        preMs,
        preMinutes: Math.round(preMs / 60000),
        lastYear
      })
    }
  }
  nostalgicArtists.sort((a, b) => b.preMs - a.preMs)

  return {
    entries: validEntries,
    topArtists,
    topTracks,
    hourlyStats,
    dayStats,
    topArtistPerYear,
    nostalgicArtists: nostalgicArtists.slice(0, 20),
    totalEntries: validEntries.length,
    dateRange
  }
}

export function parseFiles(fileContents: Array<{ name: string; content: string }>): ParsedData {
  const allEntries: SpotifyEntry[] = []

  for (const file of fileContents) {
    try {
      const format = detectFormat(file.name, file.content)
      let entries: SpotifyEntry[] = []
      const isCSV = file.name.toLowerCase().endsWith('.csv')

      switch (format) {
        case 'spotify':
          entries = parseSpotify(file.content)
          break
        case 'apple_music':
          if (isCSV) {
            entries = parseAppleMusicCSV(file.content)
          } else {
            const apJson = JSON.parse(file.content)
            entries = Array.isArray(apJson) ? parseAppleMusicJSON(apJson) : []
          }
          break
        case 'youtube_music': {
          const ytJson = JSON.parse(file.content)
          entries = Array.isArray(ytJson) ? parseYouTubeMusic(ytJson) : []
          break
        }
        case 'deezer':
          if (isCSV) {
            entries = parseDeezerCSV(file.content)
          } else {
            const dzJson = JSON.parse(file.content)
            entries = Array.isArray(dzJson) ? parseDeezerJSON(dzJson) : []
          }
          break
        case 'amazon_music':
          if (isCSV) {
            entries = parseAmazonMusicCSV(file.content)
          } else {
            const amJson = JSON.parse(file.content)
            entries = Array.isArray(amJson) ? parseAmazonMusicJSON(amJson) : []
          }
          break
        case 'tidal':
          if (isCSV) {
            entries = parseTidalCSV(file.content)
          } else {
            const tiJson = JSON.parse(file.content)
            entries = Array.isArray(tiJson) ? parseTidalJSON(tiJson) : []
          }
          break
        default: {
          // Fallback: try Spotify JSON format
          try {
            const fallback = JSON.parse(file.content)
            if (Array.isArray(fallback)) entries = fallback as SpotifyEntry[]
          } catch { /* skip */ }
        }
      }

      allEntries.push(...entries)
    } catch (err) {
      console.error(`Failed to parse ${file.name}:`, err)
    }
  }

  const validEntries = allEntries.filter(
    (e) => e.master_metadata_album_artist_name && e.ms_played > 5000
  )
  validEntries.sort((a, b) => a.ts.localeCompare(b.ts))

  return computeStatsFromEntries(validEntries)
}

export function buildListeningProfile(data: ParsedData): string {
  const top15Artists = data.topArtists
    .slice(0, 15)
    .map((a, i) => `${i + 1}. ${a.artist} (${a.totalMinutes}分)`)
    .join('\n')

  const top10Tracks = data.topTracks
    .slice(0, 10)
    .map((t, i) => `${i + 1}. "${t.track}" by ${t.artist} (${t.playCount}回)`)
    .join('\n')

  const sorted = [...data.hourlyStats].sort((a, b) => b.playCount - a.playCount)
  const top3Hours = sorted
    .slice(0, 3)
    .map((h) => `${h.hour}時台`)
    .join(', ')

  const peakDay = [...data.dayStats].sort((a, b) => b.playCount - a.playCount)[0]

  return `【リスニングプロフィール】

■ よく聴くアーティスト（再生時間順）：
${top15Artists}

■ よく聴く曲（上位10曲）：
${top10Tracks}

■ よく聴く時間帯：${top3Hours}
■ よく聴く曜日：${peakDay?.day}曜日
■ データ期間：${data.dateRange.from} 〜 ${data.dateRange.to}
■ 総再生記録数：${data.totalEntries.toLocaleString()}件`
}

export function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}分`
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  if (hours < 24) return `${hours}時間${mins > 0 ? mins + '分' : ''}`
  const days = Math.floor(hours / 24)
  const hrs = hours % 24
  return `${days}日${hrs > 0 ? hrs + '時間' : ''}`
}
