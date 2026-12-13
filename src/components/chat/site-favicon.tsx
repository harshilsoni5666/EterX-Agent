'use client';

import { useEffect, useRef, useState } from 'react';
import { Globe2 } from 'lucide-react';

type SiteFaviconProps = {
  origin: string;
  favicon?: string;
  source?: boolean;
};

const GITHUB_HOSTS = new Set([
  'github.com',
  'gist.github.com',
  'docs.github.com',
  'raw.githubusercontent.com',
]);

function readOriginHost(origin: string): { safeOrigin: string; hostname: string } {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { safeOrigin: '', hostname: '' };
    }
    return {
      safeOrigin: parsed.origin,
      hostname: parsed.hostname.replace(/^www\./i, '').toLowerCase(),
    };
  } catch {
    return { safeOrigin: '', hostname: '' };
  }
}

function isPublicHostname(hostname: string): boolean {
  return Boolean(
    hostname &&
    hostname.includes('.') &&
    !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) &&
    !hostname.endsWith('.local') &&
    !hostname.endsWith('.localhost'),
  );
}

export function SiteFavicon(props: SiteFaviconProps) {
  return <FaviconImage key={`${props.origin}:${props.favicon || ''}`} {...props} />;
}

function FaviconImage({ origin, favicon, source }: SiteFaviconProps) {
  const [index, setIndex] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const { safeOrigin, hostname } = readOriginHost(origin);
  const github = GITHUB_HOSTS.has(hostname);

  const candidates = [...new Set([
    github && '/icons/connectors/github.svg',
    favicon,
    safeOrigin && `${safeOrigin}/favicon.ico`,
    safeOrigin && `${safeOrigin}/favicon.svg`,
    isPublicHostname(hostname) && `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=32`,
  ].filter((url): url is string => Boolean(url)))];

  const src = candidates[index];
  const isLoading = !loaded && Boolean(src);

  useEffect(() => {
    const img = imgRef.current;
    if (!img || !src || !img.complete) return;
    if (img.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
      setIndex(value => value + 1);
    }
  }, [src]);

  useEffect(() => {
    if (!src || loaded) return;
    const timeout = setTimeout(() => {
      setLoaded(false);
      setIndex(value => value + 1);
    }, source ? 4_000 : 3_500);
    return () => clearTimeout(timeout);
  }, [source, src, loaded]);

  return (
    <span
      className={source ? 'eterx-source-favicon' : 'eterx-website-link-icon'}
      data-loading={isLoading ? 'true' : undefined}
      data-loaded={loaded ? 'true' : undefined}
      aria-hidden="true"
    >
      {!loaded && <Globe2 size={source ? 14 : 13} strokeWidth={1.8} />}
      {/* eslint-disable-next-line @next/next/no-img-element -- Small remote icons with per-site fallbacks. */}
      {src && (
        <img
          ref={imgRef}
          key={src}
          src={src}
          alt=""
          width={18}
          height={18}
          className="eterx-site-favicon-image"
          data-github={(github && index === 0) || undefined}
          loading="eager"
          decoding="async"
          referrerPolicy="no-referrer"
          style={{ opacity: loaded ? 1 : 0 }}
          onLoad={() => setLoaded(true)}
          onError={() => {
            setLoaded(false);
            setIndex(value => value + 1);
          }}
        />
      )}
    </span>
  );
}
