import { Router } from 'express';
import { requireAuth, AuthenticatedRequest } from '../middleware/auth';
import { matchLine, LineMatch } from '../services/trackMatcher';

const router = Router();

const MAX_MATCH_LINES = 25;
const MATCH_CONCURRENCY = 3;

router.use(requireAuth);

// Search for tracks, albums, artists, playlists
router.get('/', async (req: AuthenticatedRequest, res) => {
  try {
    const query = req.query.q as string;
    const types = (req.query.type as string)?.split(',') || ['track', 'album', 'artist', 'playlist'];
    const limit = parseInt(req.query.limit as string) || 20;

    if (!query) {
      return res.status(400).json({ error: 'Query parameter is required' });
    }

    const results = await req.spotifyService!.search(query, types, limit);
    res.json(results);
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Search failed' });
  }
});

// Match pasted "Title - Artist" lines to exact Spotify tracks
router.post('/match', async (req: AuthenticatedRequest, res) => {
  const lines: unknown = req.body?.lines;
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_MATCH_LINES) {
    return res.status(400).json({ error: `lines must be an array of 1-${MAX_MATCH_LINES} strings` });
  }

  try {
    const results: LineMatch[] = new Array(lines.length);
    let next = 0;
    const worker = async () => {
      while (next < lines.length) {
        const i = next++;
        results[i] = await matchLine(req.spotifyService!, String(lines[i]));
      }
    };
    await Promise.all(Array.from({ length: MATCH_CONCURRENCY }, worker));
    res.json(results);
  } catch (error) {
    console.error('Match error:', error);
    res.status(500).json({ error: 'Track matching failed' });
  }
});

export default router;
