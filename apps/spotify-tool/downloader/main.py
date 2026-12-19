import asyncio
import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.request
import uuid
import zipfile
from importlib.metadata import version
from pathlib import Path
from typing import Optional

import yt_dlp
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from mutagen.id3 import APIC, ID3, TALB, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK, TSRC
from pydantic import BaseModel
from ytmusicapi import YTMusic

app = FastAPI()

DOWNLOAD_DIR = Path(os.environ.get("DOWNLOAD_DIR", "/downloads"))
RETENTION_SECONDS = float(os.environ.get("RETENTION_DAYS", "3")) * 86400
MAX_STORAGE_BYTES = int(float(os.environ.get("MAX_STORAGE_GB", "15")) * 1024**3)
MIN_FREE_BYTES = int(float(os.environ.get("MIN_FREE_GB", "5")) * 1024**3)
ESTIMATED_TRACK_BYTES = 10 * 1024**2
CLEANUP_INTERVAL_SECONDS = 3600
DURATION_TOLERANCE_SECONDS = 10
PEAK_TARGET_DB = -1.0
TRACK_CONCURRENCY = int(os.environ.get("TRACK_CONCURRENCY", "4"))
EXTRACT_CONCURRENCY = int(os.environ.get("EXTRACT_CONCURRENCY", "2"))

ACTIVE_STATUSES = ("queued", "downloading", "zipping")

jobs: dict[str, dict] = {}
queue: asyncio.Queue[str] = asyncio.Queue()
thread_local = threading.local()
# yt-dlp spawns a ~300MB Deno process per video to solve YouTube's JS challenges
extract_slots = threading.Semaphore(EXTRACT_CONCURRENCY)


class Track(BaseModel):
    title: str
    artists: list[str]
    album: Optional[str] = None
    albumArtists: Optional[list[str]] = None
    releaseDate: Optional[str] = None
    trackNumber: Optional[int] = None
    discNumber: Optional[int] = None
    totalTracks: Optional[int] = None
    isrc: Optional[str] = None
    imageUrl: Optional[str] = None
    durationMs: Optional[int] = None


class CreateJobRequest(BaseModel):
    userId: str
    playlistId: str
    playlistName: str
    tracks: list[Track]


def sanitize_filename(name: str) -> str:
    cleaned = re.sub(r"[^\w\s\-]", "", name, flags=re.UNICODE)
    cleaned = re.sub(r"\s+", " ", cleaned.strip())
    return cleaned[:100] or "untitled"


def job_dir(job_id: str) -> Path:
    return DOWNLOAD_DIR / job_id


def save_job(job: dict):
    path = job_dir(job["id"]) / "job.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({k: v for k, v in job.items() if k != "tracks"}))
    tmp.replace(path)


def update_job(job: dict, **fields):
    job.update(fields)
    save_job(job)


def public_job(job: dict) -> dict:
    return {k: v for k, v in job.items() if k not in ("tracks", "cancelled")}


def dir_size(path: Path) -> int:
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def normalize(text: str) -> str:
    return re.sub(r"\W", "", text.lower())


def artist_matches(track: Track, result: dict) -> bool:
    wanted = [normalize(a) for a in track.artists if normalize(a)]
    found = [normalize(a["name"]) for a in result.get("artists") or [] if a.get("name")]
    title = normalize(result.get("title") or "")
    return any(w in f or f in w for w in wanted for f in found if f) or any(w in title for w in wanted)


def ytmusic() -> YTMusic:
    if not hasattr(thread_local, "client"):
        thread_local.client = YTMusic()
    return thread_local.client


def find_video_id(track: Track) -> Optional[str]:
    query = f"{', '.join(track.artists)} - {track.title}"
    for search_filter in ("songs", "videos"):
        results = ytmusic().search(query, filter=search_filter, limit=5)[:5]
        for result in results:
            if not result.get("videoId") or not artist_matches(track, result):
                continue
            if not track.durationMs or abs((result.get("duration_seconds") or 0) - track.durationMs / 1000) <= DURATION_TOLERANCE_SECONDS:
                return result["videoId"]
    return None


def peak_db(path: Path) -> float:
    result = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path),
         "-af", "astats=measure_perchannel=none:measure_overall=Peak_level", "-f", "null", "-"],
        capture_output=True, text=True, check=True,
    )
    return float(re.findall(r"Peak level dB: (-?[\d.]+|-inf)", result.stderr)[-1])


# Opus decodes of loudly mastered tracks overshoot 0dBFS and clip on playback
def encode_mp3(source: Path, dest: Path):
    gain = min(0.0, PEAK_TARGET_DB - peak_db(source))
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
         "-af", f"volume={gain:.2f}dB", "-c:a", "libmp3lame", "-b:a", "320k", str(dest)],
        check=True,
    )


def write_tags(mp3: Path, track: Track):
    tags = ID3()
    tags.add(TIT2(encoding=3, text=track.title))
    tags.add(TPE1(encoding=3, text=", ".join(track.artists)))
    if track.album:
        tags.add(TALB(encoding=3, text=track.album))
    if track.albumArtists:
        tags.add(TPE2(encoding=3, text=", ".join(track.albumArtists)))
    if track.releaseDate:
        tags.add(TDRC(encoding=3, text=track.releaseDate))
    if track.trackNumber:
        tags.add(TRCK(encoding=3, text=f"{track.trackNumber}/{track.totalTracks}" if track.totalTracks else str(track.trackNumber)))
    if track.discNumber:
        tags.add(TPOS(encoding=3, text=str(track.discNumber)))
    if track.isrc:
        tags.add(TSRC(encoding=3, text=track.isrc))
    if track.imageUrl:
        try:
            with urllib.request.urlopen(track.imageUrl, timeout=15) as resp:
                cover = resp.read()
            tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=cover))
        except OSError as exc:
            print(f"cover art failed for {track.title}: {exc}", flush=True)
    tags.save(mp3, v1=2, v2_version=3)


def download_track(track: Track, index: int, dest: Path) -> Path:
    video_id = find_video_id(track)
    if not video_id:
        raise RuntimeError("no match on YouTube Music")
    source = f"https://music.youtube.com/watch?v={video_id}"

    base = dest / sanitize_filename(f"{index:03d} - {', '.join(track.artists)} - {track.title}")
    opts = {
        "format": "bestaudio/best",
        "outtmpl": f"{base}.%(ext)s",
        "noplaylist": True,
        "quiet": True,
        "noprogress": True,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        with extract_slots:
            info = ydl.extract_info(source, download=False, process=False)
        info = ydl.process_ie_result(info, download=True)

    audio = Path(info["requested_downloads"][0]["filepath"])
    mp3 = base.with_suffix(".mp3")
    encode_mp3(audio, mp3)
    audio.unlink()

    write_tags(mp3, track)
    return mp3


async def run_job(job: dict):
    tracks: list[Track] = job["tracks"]
    work_dir = job_dir(job["id"]) / "tracks"
    work_dir.mkdir(exist_ok=True)
    downloaded: list[tuple[Path, str]] = []
    failed: list[str] = []

    update_job(job, status="downloading", startedAt=time.time(), message="Starting...")
    slots = asyncio.Semaphore(TRACK_CONCURRENCY)
    done = 0

    async def process(i: int, track: Track):
        nonlocal done
        async with slots:
            if job.get("cancelled"):
                return
            label = f"{track.title} - {', '.join(track.artists)}"
            update_job(job, currentTrack=label)
            started = time.time()
            try:
                mp3 = await asyncio.to_thread(download_track, track, i, work_dir)
                downloaded.append((mp3, label))
                print(f"[{job['id']}] {i}/{len(tracks)} {label} ({time.time() - started:.1f}s)", flush=True)
            except Exception as exc:
                print(f"[{job['id']}] failed {label}: {exc}", flush=True)
                failed.append(label)
            done += 1
            update_job(job, completed=done, failed=failed, message=f"Downloading {done} of {len(tracks)}")

    await asyncio.gather(*(process(i, t) for i, t in enumerate(tracks, start=1)))
    if job.get("cancelled"):
        return
    downloaded.sort()

    if not downloaded:
        raise RuntimeError("No tracks could be downloaded")

    update_job(job, status="zipping", currentTrack=None, message="Creating archive...")
    zip_path = job_dir(job["id"]) / f"{sanitize_filename(job['playlistName'])}.zip"

    def build_zip():
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED) as zf:
            used: set[str] = set()
            for mp3, name in downloaded:
                arcname = f"{sanitize_filename(name)}.mp3"
                n = 2
                while arcname.lower() in used:
                    arcname = f"{sanitize_filename(name)} ({n}).mp3"
                    n += 1
                used.add(arcname.lower())
                zf.write(mp3, arcname=arcname)
                mp3.unlink()
            if failed:
                zf.writestr("failed.txt", "\n".join(failed) + "\n")

    await asyncio.to_thread(build_zip)
    shutil.rmtree(work_dir, ignore_errors=True)

    now = time.time()
    summary = f"{len(downloaded)} of {len(tracks)} tracks"
    if failed:
        summary += f", {len(failed)} not found"
    update_job(
        job,
        status="complete",
        message=summary,
        zipName=zip_path.name,
        sizeBytes=zip_path.stat().st_size,
        finishedAt=now,
        expiresAt=now + RETENTION_SECONDS,
    )


async def worker():
    while True:
        job_id = await queue.get()
        job = jobs.get(job_id)
        if not job or job.get("cancelled"):
            continue
        try:
            await run_job(job)
        except Exception as exc:
            now = time.time()
            shutil.rmtree(job_dir(job_id) / "tracks", ignore_errors=True)
            update_job(job, status="error", message="Download failed", error=str(exc),
                       currentTrack=None, finishedAt=now, expiresAt=now + RETENTION_SECONDS)
        if job.get("cancelled"):
            delete_job(job_id)


def delete_job(job_id: str):
    jobs.pop(job_id, None)
    shutil.rmtree(job_dir(job_id), ignore_errors=True)


def load_jobs():
    DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
    for meta in DOWNLOAD_DIR.glob("*/job.json"):
        try:
            job = json.loads(meta.read_text())
        except (OSError, json.JSONDecodeError):
            shutil.rmtree(meta.parent, ignore_errors=True)
            continue
        if job["status"] in ACTIVE_STATUSES:
            now = time.time()
            shutil.rmtree(meta.parent / "tracks", ignore_errors=True)
            job.update(status="error", message="Interrupted by restart", error="The downloader restarted mid-job",
                       currentTrack=None, finishedAt=now, expiresAt=now + RETENTION_SECONDS)
            meta.write_text(json.dumps(job))
        jobs[job["id"]] = job


def cleanup_expired():
    now = time.time()
    for job_id, job in list(jobs.items()):
        if job["status"] not in ACTIVE_STATUSES and job.get("expiresAt", 0) < now:
            delete_job(job_id)
    for entry in DOWNLOAD_DIR.iterdir():
        if entry.is_dir() and entry.name not in jobs:
            shutil.rmtree(entry, ignore_errors=True)


async def periodic_cleanup():
    while True:
        cleanup_expired()
        await asyncio.sleep(CLEANUP_INTERVAL_SECONDS)


@app.on_event("startup")
async def on_startup():
    load_jobs()
    asyncio.create_task(periodic_cleanup())
    asyncio.create_task(worker())


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.get("/status")
async def status():
    usage = shutil.disk_usage(DOWNLOAD_DIR)
    return {
        "available": shutil.which("ffmpeg") is not None,
        "version": f"yt-dlp {version('yt-dlp')}",
        "usedBytes": dir_size(DOWNLOAD_DIR),
        "maxBytes": MAX_STORAGE_BYTES,
        "diskFreeBytes": usage.free,
        "retentionDays": RETENTION_SECONDS / 86400,
    }


@app.post("/jobs")
async def create_job(body: CreateJobRequest):
    for job in jobs.values():
        if job["userId"] == body.userId and job["playlistId"] == body.playlistId and job["status"] in ACTIVE_STATUSES:
            return public_job(job)

    if not body.tracks:
        raise HTTPException(status_code=400, detail="Playlist has no downloadable tracks")

    estimate = len(body.tracks) * ESTIMATED_TRACK_BYTES
    reserved = sum(len(j["tracks"]) * ESTIMATED_TRACK_BYTES for j in jobs.values() if j["status"] in ACTIVE_STATUSES)
    used = dir_size(DOWNLOAD_DIR)
    if used + reserved + estimate > MAX_STORAGE_BYTES:
        raise HTTPException(
            status_code=507,
            detail=f"Not enough download storage (~{estimate / 1024**3:.1f} GB needed). Delete finished downloads and try again.",
        )
    if shutil.disk_usage(DOWNLOAD_DIR).free - reserved - estimate < MIN_FREE_BYTES:
        raise HTTPException(status_code=507, detail="Node disk is too full to start this download")

    job_id = uuid.uuid4().hex
    job_dir(job_id).mkdir(parents=True)
    job = {
        "id": job_id,
        "userId": body.userId,
        "playlistId": body.playlistId,
        "playlistName": body.playlistName,
        "status": "queued",
        "message": "Waiting for other downloads to finish",
        "total": len(body.tracks),
        "completed": 0,
        "failed": [],
        "currentTrack": None,
        "createdAt": time.time(),
        "tracks": body.tracks,
    }
    jobs[job_id] = job
    save_job(job)
    await queue.put(job_id)
    return public_job(job)


@app.get("/jobs")
async def list_jobs(userId: str):
    user_jobs = [public_job(j) for j in jobs.values() if j["userId"] == userId]
    return sorted(user_jobs, key=lambda j: j["createdAt"], reverse=True)


@app.get("/jobs/{job_id}")
async def get_job(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return public_job(job)


@app.get("/jobs/{job_id}/file")
async def get_file(job_id: str):
    job = jobs.get(job_id)
    if not job or job["status"] != "complete":
        raise HTTPException(status_code=404, detail="Download not found or not complete")
    zip_path = job_dir(job_id) / job["zipName"]
    if not zip_path.exists():
        delete_job(job_id)
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(zip_path, media_type="application/zip", filename=job["zipName"])


@app.delete("/jobs/{job_id}")
async def remove_job(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    job["cancelled"] = True
    if job["status"] in ("downloading", "zipping"):
        job["message"] = "Cancelling..."
    else:
        delete_job(job_id)
    return {"success": True}


@app.post("/clean-cache")
async def clean_cache(userId: str):
    freed = 0
    deleted = 0
    for job_id, job in list(jobs.items()):
        if job["userId"] == userId and job["status"] not in ACTIVE_STATUSES:
            freed += dir_size(job_dir(job_id))
            delete_job(job_id)
            deleted += 1
    return {"deletedCount": deleted, "freedBytes": freed, "freedMB": f"{freed / (1024 * 1024):.2f}"}
