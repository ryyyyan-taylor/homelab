import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, X, CheckCircle2, AlertCircle, Clock } from 'lucide-react';
import { downloadApi, type DownloadJob } from '@/services/api';
import { LoadingSpinner } from './LoadingSpinner';

export const JOBS_QUERY_KEY = ['downloadJobs'];

const isActive = (job: DownloadJob) => ['queued', 'downloading', 'zipping'].includes(job.status);

export function useDownloadJobs() {
  return useQuery({
    queryKey: JOBS_QUERY_KEY,
    queryFn: downloadApi.listJobs,
    refetchInterval: (query) => (query.state.data?.some(isActive) ? 2000 : 30000)
  });
}

export function JobsMenu() {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const { data: jobs = [] } = useDownloadJobs();

  const deleteMutation = useMutation({
    mutationFn: downloadApi.deleteJob,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: JOBS_QUERY_KEY })
  });

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [open]);

  const activeCount = jobs.filter(isActive).length;
  const readyCount = jobs.filter((j) => j.status === 'complete').length;

  return (
    <div className="relative" ref={menuRef}>
      <button
        onClick={() => setOpen(!open)}
        className="relative p-2 rounded-full text-spotify-gray-100 hover:text-white hover:bg-spotify-gray-300"
        title="Downloads"
      >
        {activeCount > 0 ? <LoadingSpinner size="sm" /> : <Download size={20} />}
        {(activeCount > 0 || readyCount > 0) && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-spotify-green text-black text-xs font-semibold flex items-center justify-center">
            {activeCount || readyCount}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-96 max-h-[70vh] overflow-y-auto bg-spotify-gray-300 border border-spotify-gray-200 rounded-lg shadow-xl z-50">
          <div className="px-4 py-3 border-b border-spotify-gray-200 text-white font-semibold">Downloads</div>
          {jobs.length === 0 ? (
            <div className="px-4 py-6 text-sm text-spotify-gray-100 text-center">
              No downloads yet. Use "Download as MP3" on a playlist.
            </div>
          ) : (
            jobs.map((job) => (
              <JobRow key={job.id} job={job} onRemove={() => deleteMutation.mutate(job.id)} />
            ))
          )}
        </div>
      )}
    </div>
  );
}

function JobRow({ job, onRemove }: { job: DownloadJob; onRemove: () => void }) {
  const pct = job.status === 'complete' ? 100 : job.total ? Math.round((job.completed / job.total) * 100) : 0;

  return (
    <div className="px-4 py-3 border-b border-spotify-gray-200 last:border-b-0">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-white truncate">
            <StatusIcon status={job.status} />
            <span className="truncate">{job.playlistName}</span>
          </div>
          <div className="text-xs text-spotify-gray-100 mt-0.5">{job.message}</div>
        </div>
        <button
          onClick={onRemove}
          className="text-spotify-gray-100 hover:text-white shrink-0"
          title={job.status === 'complete' || job.status === 'error' ? 'Remove' : 'Cancel'}
        >
          <X size={16} />
        </button>
      </div>

      {(job.status === 'downloading' || job.status === 'zipping') && (
        <div className="mt-2 space-y-1">
          <div className="w-full bg-spotify-gray-400 rounded-full h-1.5 overflow-hidden">
            <div
              className="bg-spotify-green h-full transition-all duration-300 ease-out"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="flex justify-between text-xs text-spotify-gray-100">
            <span className="truncate mr-2">{job.currentTrack ?? ''}</span>
            <span className="shrink-0">
              {job.completed}/{job.total}
              {job.failed.length > 0 && ` · ${job.failed.length} missed`}
            </span>
          </div>
        </div>
      )}

      {job.status === 'complete' && (
        <div className="mt-2 flex items-center justify-between">
          <span className="text-xs text-spotify-gray-100">
            {formatBytes(job.sizeBytes)} · expires {formatExpiry(job.expiresAt)}
          </span>
          <a href={downloadApi.fileUrl(job.id)} className="btn-primary text-sm px-3 py-1 flex items-center gap-1">
            <Download size={14} />
            Save zip
          </a>
        </div>
      )}

      {job.status === 'complete' && job.failed.length > 0 && (
        <details className="mt-1 text-xs text-spotify-gray-100">
          <summary className="cursor-pointer">Tracks not found ({job.failed.length})</summary>
          <ul className="mt-1 ml-4 list-disc">
            {job.failed.map((t) => (
              <li key={t} className="truncate">{t}</li>
            ))}
          </ul>
        </details>
      )}

      {job.status === 'error' && job.error && (
        <div className="mt-1 text-xs text-red-400 break-words">{job.error}</div>
      )}
    </div>
  );
}

function StatusIcon({ status }: { status: DownloadJob['status'] }) {
  switch (status) {
    case 'complete':
      return <CheckCircle2 size={16} className="text-spotify-green shrink-0" />;
    case 'error':
      return <AlertCircle size={16} className="text-red-400 shrink-0" />;
    case 'queued':
      return <Clock size={16} className="text-spotify-gray-100 shrink-0" />;
    default:
      return <LoadingSpinner size="sm" />;
  }
}

function formatBytes(bytes?: number) {
  if (!bytes) return '';
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

function formatExpiry(expiresAt?: number) {
  if (!expiresAt) return '';
  const hours = Math.max(0, Math.round((expiresAt * 1000 - Date.now()) / 3_600_000));
  return hours >= 24 ? `in ${Math.round(hours / 24)}d` : `in ${hours}h`;
}
