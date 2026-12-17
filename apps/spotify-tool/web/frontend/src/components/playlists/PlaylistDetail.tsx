import { useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { playlistApi, downloadApi, combinedApi } from '@/services/api';
import { LoadingSpinner } from '../common/LoadingSpinner';
import { JOBS_QUERY_KEY, useDownloadJobs } from '../common/JobsMenu';
import { useInfiniteScroll } from '@/hooks/useInfiniteScroll';
import { ArrowLeft, Download, AlertCircle, ListPlus, UserPlus, FolderPlus, Copy, Check, ClipboardPaste } from 'lucide-react';
import { ContextMenu, MenuItem } from '../common/ContextMenu';
import { ImportTracksModal } from './ImportTracksModal';
import type { SpotifyTrack } from '@/types/spotify';

const PAGE_SIZE = 50;

export function PlaylistDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [isCopying, setIsCopying] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; track: SpotifyTrack } | null>(null);
  const { data: jobs } = useDownloadJobs();
  const activeJob = jobs?.find(
    (j) => j.playlistId === id && ['queued', 'downloading', 'zipping'].includes(j.status)
  );

  // Check if download is available
  const { data: downloadStatus } = useQuery({
    queryKey: ['downloadStatus'],
    queryFn: () => downloadApi.checkStatus()
  });

  const {
    data: tracksData,
    isLoading,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage
  } = useInfiniteQuery({
    queryKey: ['playlistTracks', id],
    queryFn: ({ pageParam = 0 }) => playlistApi.getPlaylistTracks(id!, PAGE_SIZE, pageParam),
    getNextPageParam: (lastPage, allPages) => {
      const totalFetched = allPages.reduce((acc, page) => acc + page.items.length, 0);
      return totalFetched < lastPage.total ? totalFetched : undefined;
    },
    enabled: !!id,
    initialPageParam: 0
  });

  const loadMoreRef = useInfiniteScroll({
    hasMore: hasNextPage ?? false,
    isLoading: isFetchingNextPage,
    onLoadMore: () => fetchNextPage()
  });

  const tracks = tracksData?.pages.flatMap(page => page.items) ?? [];
  const total = tracksData?.pages[0]?.total ?? 0;

  // Fetch all playlists for context menu
  const { data: allPlaylists } = useQuery({
    queryKey: ['allPlaylists'],
    queryFn: async () => {
      let allItems = [];
      let offset = 0;
      const limit = 50;

      while (true) {
        const data = await playlistApi.getUserPlaylists(limit, offset);
        allItems.push(...data.items);

        if (data.items.length < limit) break;
        offset += limit;
      }

      return allItems;
    }
  });

  // Mutation for adding tracks to playlist
  const addToPlaylistMutation = useMutation({
    mutationFn: ({ playlistId, trackUri }: { playlistId: string; trackUri: string }) =>
      playlistApi.addTracks(playlistId, [trackUri]),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['playlistTracks'] });
    }
  });

  // Mutation for adding artist to combined playlist
  const addArtistMutation = useMutation({
    mutationFn: ({ artistId, artistName }: { artistId: string; artistName: string }) =>
      combinedApi.addArtist(artistId, artistName),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['combinedConfig'] });
      console.log(`Added ${variables.artistName} to tracked artists`);
    },
    onError: (error) => {
      console.error('Failed to add artist:', error);
    }
  });

  // Mutation for creating artist playlist
  const createArtistPlaylistMutation = useMutation({
    mutationFn: async ({ artistId, artistName }: { artistId: string; artistName: string }) => {
      // Create playlist with artist name and #artist tag
      const playlist = await playlistApi.createPlaylist(
        artistName,
        `#artist ${artistName}`,
        true
      );
      return { playlist, artistId, artistName };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['playlists'] });
      console.log(`Created playlist for ${data.artistName}`);
    }
  });

  const downloadMutation = useMutation({
    mutationFn: () => downloadApi.startDownload(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: JOBS_QUERY_KEY });
      setNotice({ text: 'Download started. Track progress in the downloads menu (top right).' });
    },
    onError: (error: any) => {
      setNotice({ text: error.response?.data?.message || 'Failed to start download', error: true });
    }
  });

  const handleCopy = async () => {
    if (!id) return;
    setIsCopying(true);
    setNotice(null);
    try {
      const lines: string[] = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = await playlistApi.getPlaylistTracks(id, PAGE_SIZE, offset);
        for (const { track } of page.items) {
          if (track?.name) lines.push(`${track.name} - ${track.artists?.map((a) => a.name).join(', ')}`);
        }
        if (offset + PAGE_SIZE >= page.total) break;
      }
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error: any) {
      console.error('Copy failed:', error);
      setNotice({ text: error.response?.data?.message || 'Failed to copy playlist', error: true });
    } finally {
      setIsCopying(false);
    }
  };

  const handleTrackClick = (e: React.MouseEvent, track: SpotifyTrack) => {
    e.preventDefault();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      track
    });
  };

  const buildContextMenuItems = (track: SpotifyTrack): MenuItem[] => {
    const items: MenuItem[] = [];

    // Add to playlist submenu
    if (allPlaylists && allPlaylists.length > 0) {
      items.push({
        label: 'Add to playlist',
        icon: <ListPlus size={16} />,
        submenu: allPlaylists.map(playlist => ({
          label: playlist.name,
          onClick: () => {
            addToPlaylistMutation.mutate({
              playlistId: playlist.id,
              trackUri: track.uri
            });
          }
        }))
      });
    }

    // Track artist(s) in Combined playlist
    if (track.artists && track.artists.length > 0) {
      items.push({
        label: 'Track artist in Combined',
        icon: <UserPlus size={16} />,
        submenu: track.artists.map(artist => ({
          label: artist.name,
          onClick: () => {
            addArtistMutation.mutate({
              artistId: artist.id,
              artistName: artist.name
            });
          }
        }))
      });

      // Create artist playlist
      items.push({
        label: 'Create Artist Playlist',
        icon: <FolderPlus size={16} />,
        submenu: track.artists.map(artist => ({
          label: artist.name,
          onClick: () => {
            createArtistPlaylistMutation.mutate({
              artistId: artist.id,
              artistName: artist.name
            });
          }
        }))
      });
    }

    return items;
  };

  if (isLoading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <button
        onClick={() => navigate(-1)}
        className="flex items-center space-x-2 text-spotify-gray-100 hover:text-white mb-6"
      >
        <ArrowLeft size={20} />
        <span>Back</span>
      </button>

      <div className="flex items-start space-x-6 mb-8">
        <div className="text-white">
          <h1 className="text-4xl font-bold mb-2">Playlist</h1>
          <p className="text-spotify-gray-100">{total} tracks</p>
        </div>
      </div>

      <div className="space-y-4 mb-6">
        <div className="flex items-center space-x-4">
          <button
            onClick={() => downloadMutation.mutate()}
            disabled={downloadMutation.isPending || !!activeJob || !downloadStatus?.available}
            className="btn-primary flex items-center space-x-2 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {downloadMutation.isPending || activeJob ? (
              <>
                <LoadingSpinner size="sm" />
                <span>
                  {activeJob ? `Downloading ${activeJob.completed}/${activeJob.total}` : 'Starting...'}
                </span>
              </>
            ) : (
              <>
                <Download size={20} />
                <span>Download as MP3</span>
              </>
            )}
          </button>

          <button
            onClick={handleCopy}
            disabled={isCopying}
            className="flex items-center space-x-2 px-4 py-2 rounded-full border border-spotify-gray-100 text-white hover:border-white disabled:opacity-50"
            title="Copy as Title - Artist, one per line"
          >
            {isCopying ? <LoadingSpinner size="sm" /> : copied ? <Check size={20} /> : <Copy size={20} />}
            <span>{copied ? 'Copied' : 'Copy track list'}</span>
          </button>

          <button
            onClick={() => setIsImportOpen(true)}
            className="flex items-center space-x-2 px-4 py-2 rounded-full border border-spotify-gray-100 text-white hover:border-white"
            title="Paste a Title - Artist list and add the tracks"
          >
            <ClipboardPaste size={20} />
            <span>Paste tracks</span>
          </button>

          {downloadStatus && !downloadStatus.available && (
            <div className="flex items-center space-x-2 text-yellow-500 text-sm">
              <AlertCircle size={16} />
              <span>Downloads unavailable: {downloadStatus.message ?? 'downloader is not ready'}</span>
            </div>
          )}
        </div>

        {notice && (
          <div
            className={`rounded p-3 text-sm border ${
              notice.error
                ? 'bg-red-500/10 border-red-500/50 text-red-400'
                : 'bg-spotify-green/10 border-spotify-green/40 text-spotify-gray-100'
            }`}
          >
            {notice.text}
          </div>
        )}
      </div>

      <div className="space-y-1">
        {tracks.map((item, index) => {
          if (!item.track) return null;

          return (
            <div
              key={`${item.track.id}-${index}`}
              className="flex items-center space-x-3 p-2 hover:bg-spotify-gray-300 rounded group cursor-pointer"
              onClick={(e) => handleTrackClick(e, item.track)}
            >
              <span className="text-spotify-gray-100 w-8 text-right">{index + 1}</span>
              {item.track.album?.images?.[0] && (
                <img
                  src={item.track.album.images[0].url}
                  alt={item.track.album.name}
                  className="w-10 h-10 rounded"
                />
              )}
              <div className="flex-1 min-w-0">
                <div className="text-white truncate">{item.track.name}</div>
                <div className="text-spotify-gray-100 text-sm truncate">
                  {item.track.artists?.map((a) => a.name).join(', ')}
                </div>
              </div>
              {item.track.album && (
                <div className="text-spotify-gray-100 text-sm truncate hidden md:block flex-1">
                  {item.track.album.name}
                </div>
              )}
              <div className="text-spotify-gray-100 text-sm">
                {item.track.duration_ms && formatDuration(item.track.duration_ms)}
              </div>
            </div>
          );
        })}
        <div ref={loadMoreRef} className="h-4 flex items-center justify-center">
          {isFetchingNextPage && <LoadingSpinner size="sm" />}
        </div>
      </div>

      {isImportOpen && id && (
        <ImportTracksModal
          playlistId={id}
          onClose={() => setIsImportOpen(false)}
          onAdded={(count) => {
            setIsImportOpen(false);
            queryClient.invalidateQueries({ queryKey: ['playlistTracks', id] });
            setNotice({ text: `Added ${count} ${count === 1 ? 'track' : 'tracks'} to the playlist.` });
          }}
        />
      )}

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildContextMenuItems(contextMenu.track)}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}
