import { useState } from 'react';
import { Icon } from './icons.js';

/**
 * A picture from anywhere on the web (listing photos, charts agents saved).
 * Lazy, no referrer, and a quiet placeholder when the link has expired or the
 * host refuses it, instead of a broken-image glyph.
 */
export function Picture({ src, alt, className = '', onClick }: { src: string; alt: string; className?: string; onClick?: () => void }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <span className={`picture-missing ${className}`.trim()} title="This picture is no longer available"><Icon name="picture" size={16} /></span>;
  }
  return <img className={`picture ${className}`.trim()} src={src} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} onClick={onClick} />;
}

/** All pictures of a record, large first; click one to see it full size. */
export function Gallery({ urls, label }: { urls: string[]; label: string }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!urls.length) return null;
  return (
    <div className="gallery" aria-label={label}>
      <ul className="gallery-grid">
        {urls.map((u, i) => (
          <li key={u} className={i === 0 ? 'gallery-cover' : undefined}>
            <button type="button" className="gallery-item" onClick={() => setOpen(i)} aria-label={`Photo ${i + 1} of ${urls.length}`}><Picture src={u} alt="" /></button>
          </li>
        ))}
      </ul>
      {open !== null ? (
        <div className="gallery-zoom" role="dialog" aria-label={`Photo ${open + 1} of ${urls.length}`} onClick={() => setOpen(null)} onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(null);
          if (e.key === 'ArrowRight') setOpen((n) => ((n ?? 0) + 1) % urls.length);
          if (e.key === 'ArrowLeft') setOpen((n) => ((n ?? 0) - 1 + urls.length) % urls.length);
        }} tabIndex={-1} ref={(el) => el?.focus()}>
          <img src={urls[open]} alt="" referrerPolicy="no-referrer" />
          {urls.length > 1 ? (
            <div className="gallery-nav" onClick={(e) => e.stopPropagation()}>
              <button type="button" onClick={() => setOpen((open - 1 + urls.length) % urls.length)} aria-label="Previous photo"><Icon name="left" size={18} /></button>
              <span>{open + 1} / {urls.length}</span>
              <button type="button" onClick={() => setOpen((open + 1) % urls.length)} aria-label="Next photo"><Icon name="right" size={18} /></button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
