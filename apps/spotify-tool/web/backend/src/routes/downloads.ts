import { Router } from 'express';
import axios from 'axios';
import { requireAuth, AuthenticatedRequest } from '../middleware/auth';
import { downloaderClient, DownloadTrack } from '../services/downloaderClient';
import { NOT_OWNED_PLAYLIST_MESSAGE } from '../services/spotifyService';

const router = Router();

router.use(requireAuth);

const PAGE_SIZE = 50;

async function getOwnedJob(req: AuthenticatedRequest, jobId: string) {
  try {
    const job = await downloaderClient.getJob(jobId);
    return job.userId === req.userId ? job : null;
  } catch {
    return null;
  }
}

// Start a playlist download; the downloader works from this track list, never Spotify directly
router.post('/playlist/:id', async (req: AuthenticatedRequest, res) => {
  const playlistId = req.params.id;

  try {
    const playlist = await req.spotifyService!.getPlaylist(playlistId);

    const tracks: DownloadTrack[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await req.spotifyService!.getPlaylistTracks(playlistId, PAGE_SIZE, offset);
      for (const { track } of page.items) {
        if (!track?.name || !track.artists?.length) continue;
        tracks.push({
          title: track.name,
          artists: track.artists.map((a: any) => a.name),
          album: track.album?.name,
          albumArtists: track.album?.artists?.map((a: any) => a.name),
          releaseDate: track.album?.release_date,
          trackNumber: track.track_number,
          discNumber: track.disc_number,
          totalTracks: track.album?.total_tracks,
          isrc: track.external_ids?.isrc,
          imageUrl: track.album?.images?.[0]?.url,
          durationMs: track.duration_ms
        });
      }
      if (!page.next) break;
    }

    const job = await downloaderClient.createJob(req.userId!, playlistId, playlist.name, tracks);
    res.json(job);
  } catch (error) {
    console.error('Playlist download error:', error);
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    const message = status === 403
      ? NOT_OWNED_PLAYLIST_MESSAGE
      : axios.isAxiosError(error)
        ? error.response?.data?.detail || error.response?.data?.error?.message || error.message
        : error instanceof Error ? error.message : 'Unknown error';
    res.status(status === 403 || status === 507 ? status : 500).json({
      error: 'Failed to start download',
      message
    });
  }
});

router.get('/jobs', async (req: AuthenticatedRequest, res) => {
  try {
    res.json(await downloaderClient.listJobs(req.userId!));
  } catch (error) {
    console.error('List jobs error:', error);
    res.status(502).json({ error: 'Downloader service unreachable' });
  }
});

router.delete('/jobs/:jobId', async (req: AuthenticatedRequest, res) => {
  const job = await getOwnedJob(req, req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  await downloaderClient.deleteJob(job.id);
  res.json({ success: true });
});

// Proxied straight through from the downloader service
router.get('/jobs/:jobId/file', async (req: AuthenticatedRequest, res) => {
  const job = await getOwnedJob(req, req.params.jobId);
  if (!job || job.status !== 'complete') {
    return res.status(404).json({ error: 'Download not found or not complete' });
  }

  try {
    const upstream = await downloaderClient.streamFile(job.id);
    res.setHeader('Content-Type', 'application/zip');
    if (upstream.headers['content-length']) {
      res.setHeader('Content-Length', String(upstream.headers['content-length']));
    }
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${job.zipName!.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(job.zipName!)}`
    );
    upstream.data.pipe(res);
  } catch (error) {
    console.error('File download error:', error);
    res.status(404).json({ error: 'File not found' });
  }
});

router.get('/status', async (req: AuthenticatedRequest, res) => {
  const status = await downloaderClient.checkStatus();
  res.json(status);
});

router.post('/clean-cache', async (req: AuthenticatedRequest, res) => {
  try {
    const result = await downloaderClient.cleanCache(req.userId!);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Clean cache error:', error);
    res.status(500).json({
      error: 'Failed to clean cache',
      message: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

export default router;
