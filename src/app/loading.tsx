import splashLogo from '../../electron/splash-logo.png';

export default function Loading() {
  const maskUrl = `url("${splashLogo.src}")`;
  return (
    <div
      className="eterx-startup"
      aria-label="EterX startup"
      aria-busy="true"
    >
      <div className="eterx-startup-drag" aria-hidden="true" />
      <div className="eterx-startup-logo-wrap" aria-hidden="true">
        <img
          src={splashLogo.src}
          width={splashLogo.width}
          height={splashLogo.height}
          alt=""
          draggable={false}
          className="eterx-startup-logo"
        />
        <span
          className="eterx-startup-logo-shimmer"
          aria-hidden="true"
          style={{
            WebkitMaskImage: maskUrl,
            maskImage: maskUrl,
          }}
        />
      </div>
    </div>
  );
}
