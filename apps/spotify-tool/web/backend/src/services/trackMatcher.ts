import axios from 'axios';
import { SpotifyService } from './spotifyService';

const MAX_CANDIDATES = 5;
const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 30_000;

const VERSION_TAGS = [
  'remix', 'mix', 'live', 'acoustic', 'remaster', 'remastered', 'sped up', 'slowed', 'reverb',
  'karaoke', 'instrumental', 'demo', 'edit', 'cover', 'version', 'extended', 'mono', 'stereo',
  'rerecorded', 're recorded', 'unplugged', 'session', 'orchestral', 'piano', 'nightcore', 'clean'
];

export interface MatchCandidate {
  uri: string;
  name: string;
  artists: string[];
  album: string;
  albumImage?: string;
  durationMs: number;
  explicit: boolean;
}

export interface LineMatch {
  line: string;
  title: string;
  artist: string;
  status: 'matched' | 'check' | 'not_found';
  candidates: MatchCandidate[];
}

const stripFeat = (s: string) => s.replace(/[([]\s*(feat|ft|with)\.?\s[^)\]]*[)\]]/gi, '').replace(/\s-\s*(feat|ft)\.?\s.*$/i, '');

const normalize = (s: string) =>
  s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function versionTags(title: string): Set<string> {
  const qualifiers = [...title.matchAll(/[([]([^)\]]*)[)\]]/g)].map((m) => m[1]);
  const dash = title.split(' - ').slice(1);
  const text = ` ${normalize([...qualifiers, ...dash].join(' '))} `;
  return new Set(VERSION_TAGS.filter((tag) => text.includes(` ${tag} `)));
}

export function parseLine(line: string): { title: string; artist: string } | null {
  const idx = line.lastIndexOf(' - ');
  if (idx <= 0) return null;
  const title = line.slice(0, idx).trim();
  const artist = line.slice(idx + 3).trim();
  return title && artist ? { title, artist } : null;
}

function toCandidate(track: any): MatchCandidate {
  return {
    uri: track.uri,
    name: track.name,
    artists: track.artists.map((a: any) => a.name),
    album: track.album?.name,
    albumImage: track.album?.images?.at(-1)?.url,
    durationMs: track.duration_ms,
    explicit: track.explicit
  };
}

async function searchTracks(spotify: SpotifyService, query: string): Promise<any[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      const data = await spotify.search(query, ['track'], 10);
      return (data.tracks?.items ?? []).filter(Boolean);
    } catch (error) {
      if (!axios.isAxiosError(error) || error.response?.status !== 429 || attempt >= MAX_RETRIES) throw error;
      const retryAfter = Number(error.response.headers['retry-after']) || 2;
      await new Promise((r) => setTimeout(r, Math.min(retryAfter * 1000, MAX_RETRY_WAIT_MS)));
    }
  }
}

function rank(title: string, artist: string, tracks: any[]) {
  const wantTitle = normalize(stripFeat(title));
  const wantTags = versionTags(title);
  const wantArtists = ` ${normalize(artist)} `;

  const explicitKeys = new Set(
    tracks.filter((t) => t.explicit).map((t) => `${normalize(t.name)}|${normalize(t.album?.name ?? '')}`)
  );

  return tracks
    .filter((t) => t.explicit || !explicitKeys.has(`${normalize(t.name)}|${normalize(t.album?.name ?? '')}`))
    .map((track, order) => {
      const artistMatch = track.artists.some((a: any) => wantArtists.includes(` ${normalize(a.name)} `));
      const exactTitle = normalize(stripFeat(track.name)) === wantTitle;
      const gotTags = new Set([...versionTags(track.name), ...versionTags(track.album?.name ?? '')]);
      const tagMismatches =
        [...gotTags].filter((t) => !wantTags.has(t)).length + [...wantTags].filter((t) => !gotTags.has(t)).length;
      const score = (exactTitle ? 500 : 0) - tagMismatches * 200 - order;
      return { track, artistMatch, exactTitle: exactTitle && tagMismatches === 0, score };
    })
    .filter((r) => r.artistMatch)
    .sort((a, b) => b.score - a.score);
}

const quote = (s: string) => s.replace(/"/g, '');

export async function matchLine(spotify: SpotifyService, line: string): Promise<LineMatch> {
  const parsed = parseLine(line);
  if (!parsed) return { line, title: line, artist: '', status: 'not_found', candidates: [] };
  const { title, artist } = parsed;

  const baseTitle = stripFeat(title).split(' - ')[0];
  let tracks = await searchTracks(spotify, `track:"${quote(baseTitle)}" artist:"${quote(artist.split(', ')[0])}"`);
  let ranked = rank(title, artist, tracks);

  if (!ranked.some((r) => r.exactTitle)) {
    tracks = await searchTracks(spotify, `${stripFeat(title)} ${artist}`);
    const seen = new Set(ranked.map((r) => r.track.uri));
    ranked = rank(title, artist, [...ranked.map((r) => r.track), ...tracks.filter((t) => !seen.has(t.uri))]);
  }

  const best = ranked[0];
  const status = !best ? 'not_found' : best.exactTitle ? 'matched' : 'check';
  return {
    line,
    title,
    artist,
    status,
    candidates: ranked.slice(0, MAX_CANDIDATES).map((r) => toCandidate(r.track))
  };
}
