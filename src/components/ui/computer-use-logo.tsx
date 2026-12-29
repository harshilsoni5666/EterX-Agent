import { useId } from 'react';

/** Crop the original artwork at its white rim. The source includes stray
 * pixels and a detached star, so a rectangular viewBox alone isn't enough. */
export function ComputerUseLogo({ size, className }: { size: number; className?: string }) {
  const clip = useId();
  return (
    <svg width={size} height={size} viewBox="160 160 1680 1680" className={className}
      aria-hidden="true" focusable="false">
      <defs>
        <clipPath id={clip}>
          <path d="M1000 169
            C855 169 761 276 585 368
            C446 441 332 480 279 604
            C236 704 256 861 256 1000
            C256 1139 236 1296 279 1396
            C332 1520 446 1559 585 1632
            C761 1724 855 1831 1000 1831
            C1145 1831 1239 1724 1415 1632
            C1554 1559 1668 1520 1721 1396
            C1764 1296 1744 1139 1744 1000
            C1744 861 1764 704 1721 604
            C1668 480 1554 441 1415 368
            C1239 276 1145 169 1000 169Z" />
        </clipPath>
      </defs>
      <image href="/icons/ui/computer-use-badge.png" width="2000" height="2000" clipPath={`url(#${clip})`} />
    </svg>
  );
}
