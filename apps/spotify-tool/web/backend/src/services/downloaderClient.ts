import axios from 'axios';
import { serverConfig } from '../config/spotify';

const downloader = axios.create({
  baseURL: serverConfig.downloaderUrl,
  timeout: 10_000
});

export interface DownloadTrack {
  title: string;
  artists: string[];
  album?: string;
  albumArtists?: string[];
  releaseDate?: string;
  trackNumber?: number;
  discNumber?: number;
  totalTracks?: number;
  isrc?: string;
  imageUrl?: string;
  durationMs?: number;
}

export interface DownloadJob {
  id: string;
  userId: string;
  playlistId: string;
  playlistName: string;
  status: 'queued' | 'downloading' | 'zipping' | 'complete' | 'error';
  message: string;
  total: number;
  completed: number;
  failed: string[];
  currentTrack: string | null;
  createdAt: number;
  finishedAt?: number;
  expiresAt?: number;
  sizeBytes?: number;
  zipName?: string;
  error?: string;
}

export const downloaderClient = {
  async checkStatus(): Promise<{ available: boolean; version?: string; message?: string }> {
    try {
      const { data } = await downloader.get('/status');
      return data;
    } catch {
      return { available: false, message: 'Downloader service unreachable' };
    }
  },

  async createJob(userId: string, playlistId: string, playlistName: string, tracks: DownloadTrack[]): Promise<DownloadJob> {
    const { data } = await downloader.post('/jobs', { userId, playlistId, playlistName, tracks });
    return data;
  },

  async listJobs(userId: string): Promise<DownloadJob[]> {
    const { data } = await downloader.get('/jobs', { params: { userId } });
    return data;
  },

  async getJob(jobId: string): Promise<DownloadJob> {
    const { data } = await downloader.get(`/jobs/${jobId}`);
    return data;
  },

  async deleteJob(jobId: string) {
    const { data } = await downloader.delete(`/jobs/${jobId}`);
    return data;
  },

  // Returns a readable stream of the zip so the route can pipe it straight through.
  async streamFile(jobId: string) {
    return downloader.get(`/jobs/${jobId}/file`, { responseType: 'stream', timeout: 0 });
  },

  async cleanCache(userId: string) {
    const { data } = await downloader.post('/clean-cache', null, { params: { userId } });
    return data;
  }
};
