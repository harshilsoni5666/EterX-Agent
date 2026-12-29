'use client';

import { LoaderCircle, Pause, Play, RotateCcw, Volume2, VolumeX } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AnnouncementVideo } from '../../lib/app-presentation/contract';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';

export function AnnouncementVideoPlayer({ video, title, autoplay, onAspect }: {
  video: AnnouncementVideo;
  title: string;
  autoplay: boolean;
  onAspect?: (ratio: number) => void;
}) {
  const media = useRef<HTMLVideoElement>(null);
  const [muted, setMuted] = useState(video.muted || autoplay);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(autoplay);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  function play() {
    const element = media.current;
    if (!element) return;
    setWaiting(true);
    void element.play().catch(() => setWaiting(false));
  }

  useEffect(() => {
    const element = media.current;
    if (!element) return;
    let active = true;
    let destroyStream: (() => void) | undefined;
    let resume = false;
    const start = () => {
      if (!active || !autoplay) return;
      if (!isAppVisible()) { resume = true; return; }
      void element.play().catch(() => { if (active) setWaiting(false); });
    };
    const fail = () => {
      if (active) {
        setFailed(true);
        setPlaying(false);
        setWaiting(false);
      }
    };
    const visibility = () => {
      if (!isAppVisible()) {
        if (document.pictureInPictureElement === element) return;
        if (!element.paused && !element.ended) {
          resume = true;
          element.pause();
        }
      } else if (resume) {
        resume = false;
        void element.play().catch(() => {});
      }
    };
    const stopVisibility = subscribeAppVisibility(visibility);
    element.addEventListener('leavepictureinpicture', visibility);

    if (video.stream !== 'hls' || element.canPlayType('application/vnd.apple.mpegurl')) {
      element.src = video.url;
      start();
    } else {
      void import('hls.js').then(({ default: Hls, FetchLoader }) => {
        if (!active) return;
        if (!Hls.isSupported()) { fail(); return; }
        const origin = new URL(video.url);
        const directory = origin.pathname.slice(0, origin.pathname.lastIndexOf('/') + 1);
        const hls = new Hls({
          enableWorker: false,
          maxBufferLength: 16,
          maxMaxBufferLength: 30,
          backBufferLength: 12,
          loader: FetchLoader,
          fetchSetup({ url: input }, init) {
            const url = new URL(input);
            if (url.origin !== origin.origin || !url.pathname.startsWith(directory)) {
              throw new Error('Unexpected announcement stream URL.');
            }
            return new Request(url, { ...init, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
          },
        });
        destroyStream = () => hls.destroy();
        hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(video.url));
        hls.on(Hls.Events.MANIFEST_PARSED, start);
        hls.on(Hls.Events.ERROR, (_event, error) => {
          if (!error.fatal) return;
          hls.stopLoad();
          element.pause();
          fail();
        });
        hls.attachMedia(element);
      }).catch(fail);
    }

    return () => {
      active = false;
      stopVisibility();
      element.removeEventListener('leavepictureinpicture', visibility);
      destroyStream?.();
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [attempt, autoplay, video.stream, video.url]);

  return <div className="eterx-announcement-video">
    <video key={attempt} ref={media} aria-label={title} playsInline muted={muted} loop={video.loop}
      preload={autoplay ? 'auto' : 'metadata'} disablePictureInPicture
      onLoadedMetadata={event => {
        const { videoWidth, videoHeight } = event.currentTarget;
        if (videoWidth > 0 && videoHeight > 0) onAspect?.(videoWidth / videoHeight);
      }}
      onCanPlay={() => setWaiting(false)} onWaiting={() => setWaiting(true)}
      onPlaying={() => { setPlaying(true); setWaiting(false); }}
      onPause={() => { setPlaying(false); setWaiting(false); }}
      onEnded={() => { setPlaying(false); setWaiting(false); }}
      onError={() => { setFailed(true); setPlaying(false); setWaiting(false); }} />
    {failed ? <div className="eterx-media-status" role="status">
      <p>Could not play this video.</p>
      <button className="eterx-media-glass eterx-media-action" type="button"
        onClick={() => { setFailed(false); setWaiting(autoplay); setAttempt(value => value + 1); }}>
        <RotateCcw size={15} /> Retry
      </button>
    </div> : waiting ? <div className="eterx-media-status" role="status">
      <LoaderCircle size={24} className="eterx-media-spinner" aria-hidden="true" />
      <span className="eterx-media-sr">Loading video</span>
    </div> : !playing && <div className="eterx-media-status">
      <button className="eterx-media-glass eterx-media-play" type="button" aria-label="Play video" onClick={play}>
        <Play size={25} fill="currentColor" />
      </button>
    </div>}
    {!failed && <div className="eterx-media-playback">
      <button className="eterx-media-glass" type="button" title={playing ? 'Pause video' : 'Play video'}
        aria-label={playing ? 'Pause video' : 'Play video'} onClick={() => playing ? media.current?.pause() : play()}>
        {playing ? <Pause size={16} /> : <Play size={16} />}
      </button>
      <button className="eterx-media-glass" type="button" title={muted ? 'Unmute video' : 'Mute video'}
        aria-label={muted ? 'Unmute video' : 'Mute video'} onClick={() => setMuted(value => !value)}>
        {muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
      </button>
    </div>}
  </div>;
}
