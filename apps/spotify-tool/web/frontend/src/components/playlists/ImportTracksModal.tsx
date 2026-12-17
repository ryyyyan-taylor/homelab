import { useEffect, useMemo, useRef, useState } from 'react';
import { X, Trash2, AlertTriangle, CheckCircle2, XCircle, Copy } from 'lucide-react';
import { playlistApi, searchApi, type LineMatch } from '@/services/api';
import { LoadingSpinner } from '../common/LoadingSpinner';

const MATCH_BATCH_SIZE = 10;
const ADD_BATCH_SIZE = 100;
const PAGE_SIZE = 50;

interface Row {
  key: number;
  line: string;
  match: LineMatch | null;
  selected: number;
}

type RowStatus = 'pending' | 'matched' | 'check' | 'not_found' | 'in_playlist' | 'duplicate';

interface Props {
  playlistId: string;
  onClose: () => void;
  onAdded: (count: number) => void;
}

export function ImportTracksModal({ playlistId, onClose, onAdded }: Props) {
  const [text, setText] = useState('');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [existingUris, setExistingUris] = useState<Set<string>>(new Set());
  const [isMatching, setIsMatching] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelledRef = useRef(false);

  useEffect(() => {
    cancelledRef.current = false;
    (async () => {
      const uris = new Set<string>();
      try {
        for (let offset = 0; ; offset += PAGE_SIZE) {
          const page = await playlistApi.getPlaylistTracks(playlistId, PAGE_SIZE, offset);
          page.items.forEach(({ track }) => track?.uri && uris.add(track.uri));
          if (offset + PAGE_SIZE >= page.total) break;
        }
      } catch (e: any) {
        setError(e.response?.data?.message || 'Could not load existing playlist tracks');
      }
      if (!cancelledRef.current) setExistingUris(uris);
    })();
    return () => {
      cancelledRef.current = true;
    };
  }, [playlistId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !isAdding && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, isAdding]);

  const statuses = useMemo(() => {
    const seen = new Set<string>();
    return (rows ?? []).map((row): RowStatus => {
      if (!row.match) return 'pending';
      const uri = row.match.candidates[row.selected]?.uri;
      if (!uri) return 'not_found';
      if (existingUris.has(uri)) return 'in_playlist';
      if (seen.has(uri)) return 'duplicate';
      seen.add(uri);
      return row.match.status === 'matched' ? 'matched' : 'check';
    });
  }, [rows, existingUris]);

  const addableUris = (rows ?? [])
    .filter((_, i) => statuses[i] === 'matched' || statuses[i] === 'check')
    .map((row) => row.match!.candidates[row.selected].uri);
  const counts = statuses.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s]: (acc[s] ?? 0) + 1 }), {});

  const handleFind = async () => {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return;

    setError(null);
    setRows(lines.map((line, key) => ({ key, line, match: null, selected: 0 })));
    setIsMatching(true);
    try {
      for (let i = 0; i < lines.length && !cancelledRef.current; i += MATCH_BATCH_SIZE) {
        const results = await searchApi.matchLines(lines.slice(i, i + MATCH_BATCH_SIZE));
        setRows((prev) =>
          prev!.map((row) => (row.key >= i && row.key < i + results.length ? { ...row, match: results[row.key - i] } : row))
        );
      }
    } catch (e: any) {
      setError(e.response?.data?.error || 'Track matching failed partway through');
    } finally {
      setIsMatching(false);
    }
  };

  const handleAdd = async () => {
    setIsAdding(true);
    setError(null);
    try {
      for (let i = 0; i < addableUris.length; i += ADD_BATCH_SIZE) {
        await playlistApi.addTracks(playlistId, addableUris.slice(i, i + ADD_BATCH_SIZE));
      }
      onAdded(addableUris.length);
    } catch (e: any) {
      setError(e.response?.data?.error || 'Failed to add tracks');
      setIsAdding(false);
    }
  };

  const updateRow = (key: number, patch: Partial<Row>) =>
    setRows((prev) => prev!.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const removeRow = (key: number) => setRows((prev) => prev!.filter((row) => row.key !== key));

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4" onMouseDown={() => !isAdding && onClose()}>
      <div
        className="bg-spotify-gray-400 border border-spotify-gray-200 rounded-lg w-full max-w-3xl max-h-[85vh] flex flex-col"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-spotify-gray-200">
          <h2 className="text-white text-lg font-semibold">Paste tracks</h2>
          <button onClick={onClose} disabled={isAdding} className="text-spotify-gray-100 hover:text-white">
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
          {rows === null ? (
            <>
              <p className="text-sm text-spotify-gray-100">
                One track per line as <code className="text-white">Title - Artist, Artist</code>, the same format as
                Copy track list.
              </p>
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                autoFocus
                rows={14}
                placeholder={'Mr. Brightside - The Killers\nGet Lucky (feat. Pharrell Williams and Nile Rodgers) - Daft Punk, Pharrell Williams, Nile Rodgers'}
                className="w-full bg-spotify-gray-300 text-white text-sm font-mono rounded p-3 border border-spotify-gray-200 focus:outline-none focus:border-spotify-green"
              />
            </>
          ) : (
            <>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-spotify-gray-100">
                <span>{counts.matched ?? 0} matched</span>
                {counts.check ? <span className="text-yellow-400">{counts.check} to review</span> : null}
                {counts.not_found ? <span className="text-red-400">{counts.not_found} not found</span> : null}
                {counts.in_playlist ? <span>{counts.in_playlist} already in playlist</span> : null}
                {counts.duplicate ? <span>{counts.duplicate} duplicate</span> : null}
                {isMatching && (
                  <span className="flex items-center gap-1">
                    <LoadingSpinner size="sm" /> Matching {rows.length - (counts.pending ?? 0)}/{rows.length}
                  </span>
                )}
              </div>
              <div className="space-y-1">
                {rows.map((row, i) => (
                  <MatchRow
                    key={row.key}
                    row={row}
                    status={statuses[i]}
                    onSelect={(selected) => updateRow(row.key, { selected })}
                    onRemove={() => removeRow(row.key)}
                  />
                ))}
              </div>
            </>
          )}
          {error && (
            <div className="bg-red-500/10 border border-red-500/50 rounded p-3 text-red-400 text-sm">{error}</div>
          )}
        </div>

        <div className="flex items-center justify-end gap-3 px-5 py-4 border-t border-spotify-gray-200">
          {rows === null ? (
            <button onClick={handleFind} disabled={!text.trim()} className="btn-primary disabled:opacity-50">
              Find tracks
            </button>
          ) : (
            <>
              <button onClick={() => setRows(null)} disabled={isMatching || isAdding} className="btn-secondary disabled:opacity-50">
                Edit list
              </button>
              <button
                onClick={handleAdd}
                disabled={isMatching || isAdding || addableUris.length === 0}
                className="btn-primary flex items-center gap-2 disabled:opacity-50"
              >
                {isAdding && <LoadingSpinner size="sm" />}
                Add {addableUris.length} {addableUris.length === 1 ? 'track' : 'tracks'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function MatchRow({
  row,
  status,
  onSelect,
  onRemove
}: {
  row: Row;
  status: RowStatus;
  onSelect: (index: number) => void;
  onRemove: () => void;
}) {
  const candidate = row.match?.candidates[row.selected];
  const muted = status === 'in_playlist' || status === 'duplicate' || status === 'not_found';

  return (
    <div
      className={`flex items-center gap-3 p-2 rounded ${
        status === 'check' ? 'bg-yellow-500/10 border border-yellow-500/30' : 'hover:bg-spotify-gray-300'
      } ${muted ? 'opacity-60' : ''}`}
    >
      <RowIcon status={status} />
      {candidate?.albumImage ? (
        <img src={candidate.albumImage} alt="" className="w-10 h-10 rounded shrink-0" />
      ) : (
        <div className="w-10 h-10 rounded bg-spotify-gray-300 shrink-0" />
      )}
      <div className="flex-1 min-w-0">
        <div className="text-xs text-spotify-gray-100 truncate" title={row.line}>
          {row.line}
        </div>
        {status === 'pending' ? (
          <div className="text-sm text-spotify-gray-100">Searching...</div>
        ) : !candidate ? (
          <div className="text-sm text-red-400">No matching track found</div>
        ) : row.match!.candidates.length > 1 ? (
          <select
            value={row.selected}
            onChange={(e) => onSelect(Number(e.target.value))}
            className="w-full bg-transparent text-white text-sm truncate focus:outline-none cursor-pointer"
          >
            {row.match!.candidates.map((c, i) => (
              <option key={c.uri} value={i} className="bg-spotify-gray-300">
                {candidateLabel(c)}
              </option>
            ))}
          </select>
        ) : (
          <div className="text-white text-sm truncate">{candidateLabel(candidate)}</div>
        )}
        {status === 'in_playlist' && <div className="text-xs text-spotify-gray-100">Already in playlist, skipped</div>}
        {status === 'duplicate' && <div className="text-xs text-spotify-gray-100">Duplicate of an earlier line, skipped</div>}
      </div>
      <button onClick={onRemove} className="text-spotify-gray-100 hover:text-white shrink-0" title="Remove">
        <Trash2 size={16} />
      </button>
    </div>
  );
}

function RowIcon({ status }: { status: RowStatus }) {
  switch (status) {
    case 'pending':
      return <LoadingSpinner size="sm" />;
    case 'matched':
      return <CheckCircle2 size={16} className="text-spotify-green shrink-0" />;
    case 'check':
      return <AlertTriangle size={16} className="text-yellow-400 shrink-0" />;
    case 'not_found':
      return <XCircle size={16} className="text-red-400 shrink-0" />;
    default:
      return <Copy size={16} className="text-spotify-gray-100 shrink-0" />;
  }
}

function candidateLabel(c: { name: string; artists: string[]; album: string; explicit: boolean }) {
  return `${c.name} — ${c.artists.join(', ')} · ${c.album}${c.explicit ? ' [E]' : ''}`;
}
