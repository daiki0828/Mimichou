import { type VercelRequest, type VercelResponse } from '@vercel/node'
import jwt from 'jsonwebtoken'

export default function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })

  const teamId = process.env.APPLE_TEAM_ID
  const keyId = process.env.APPLE_MUSIC_KEY_ID
  const privateKey = process.env.APPLE_MUSIC_PRIVATE_KEY

  if (!teamId || !keyId || !privateKey) {
    return res.status(500).json({ error: 'Apple Music credentials not configured' })
  }

  // Normalize private key (env var might have escaped newlines)
  const normalizedKey = privateKey.replace(/\\n/g, '\n')

  try {
    const token = jwt.sign({ iss: teamId }, normalizedKey, {
      algorithm: 'ES256',
      expiresIn: '180d',
      keyid: keyId,
    })
    return res.status(200).json({ token })
  } catch (e) {
    return res.status(500).json({ error: 'Failed to generate token', detail: e instanceof Error ? e.message : String(e) })
  }
}
