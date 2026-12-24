import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Pause,
  Play,
  SlidersHorizontal,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { MediaAsset, MotionMode } from '../utils/mediaAndSlides';
import { sanitizeCtaUrl } from '../utils/mediaAndSlides';

interface MotionSlideDeckProps {
  assets: MediaAsset[];
  className?: string;
  compact?: boolean;
  onCtaClick?: (url: string) => void;
}

export const MotionSlideDeck: React.FC<MotionSlideDeckProps> = ({
  assets,
  className = '',
  compact = false,
  onCtaClick,
}) => {
  const { locale, isRtl } = useI18n();
  const visibleSlides = useMemo(
    () => assets.filter((a) => a.published).sort((a, b) => a.sortOrder - b.sortOrder),
    [assets],
  );

  const [activeIndex, setActiveIndex] = useState(0);
  const [subFrameIndex, setSubFrameIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState<0.75 | 1 | 1.5>(1);
  const [showNotes, setShowNotes] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [parallaxOffset, setParallaxOffset] = useState(0);
  const touchStartX = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      setReducedMotion(mq.matches);
      if (mq.matches) setPlaying(false);
    };
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  useEffect(() => {
    if (activeIndex >= visibleSlides.length) {
      setActiveIndex(0);
      setSubFrameIndex(0);
    }
  }, [activeIndex, visibleSlides.length]);

  const current = visibleSlides[activeIndex];
  const hasDeckFrames = Boolean(current?.slides && current.slides.length > 0);
  const currentFrame = hasDeckFrames ? current.slides[subFrameIndex % current.slides.length] : null;

  useEffect(() => {
    if (!playing || reducedMotion || visibleSlides.length <= 1 || !current) return;
    const ms = Math.max(2500, Math.round((current.durationSec * 1000) / speed));
    const timer = window.setInterval(() => {
      setActiveIndex((prev) => (prev + 1) % visibleSlides.length);
      setSubFrameIndex(0);
    }, ms);
    return () => window.clearInterval(timer);
  }, [playing, reducedMotion, visibleSlides.length, current, speed]);

  if (visibleSlides.length === 0 || !current) {
    return null;
  }

  const goPrev = () => {
    setActiveIndex((prev) => (prev - 1 + visibleSlides.length) % visibleSlides.length);
    setSubFrameIndex(0);
  };
  const goNext = () => {
    setActiveIndex((prev) => (prev + 1) % visibleSlides.length);
    setSubFrameIndex(0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (isRtl) goPrev();
      else goNext();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (isRtl) goNext();
      else goPrev();
    } else if (e.key === ' ') {
      e.preventDefault();
      setPlaying((p) => !p);
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    touchStartX.current = e.touches[0]?.clientX ?? null;
  };
  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (touchStartX.current === null) return;
    const delta = (e.changedTouches[0]?.clientX ?? touchStartX.current) - touchStartX.current;
    touchStartX.current = null;
    if (Math.abs(delta) < 40) return;
    if (delta < 0) {
      if (isRtl) goPrev();
      else goNext();
    } else {
      if (isRtl) goNext();
      else goPrev();
    }
  };

  const handlePointerMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (reducedMotion || current.motionMode !== 'parallax') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const rel = (e.clientX - rect.left) / Math.max(1, rect.width) - 0.5;
    setParallaxOffset(Math.round(rel * 18));
  };

  const title = locale === 'ar' ? current.titleAr || current.titleEn : current.titleEn;
  const caption = locale === 'ar' ? current.captionAr || current.captionEn : current.captionEn;
  const ctaLabel = locale === 'ar' ? current.ctaLabelAr || current.ctaLabelEn : current.ctaLabelEn;
  const safeCta = sanitizeCtaUrl(current.ctaUrl);
  const safeMedia = sanitizeCtaUrl(current.mediaUrl);
  const activeMediaUrl =
    currentFrame?.thumbnailDataUrl || (safeMedia.ok && safeMedia.url ? safeMedia.url : '');

  const motionClass = (() => {
    if (reducedMotion) return '';
    const mode: MotionMode = current.motionMode;
    if (mode === 'panoramic_ken_burns') return 'wts-motion-ken-burns';
    if (mode === 'panoramic_scroll') return 'wts-motion-pan-scroll';
    return '';
  })();

  const motionLabelMap: Record<MotionMode, { en: string; ar: string }> = {
    panoramic_ken_burns: { en: 'Ken Burns', ar: 'كين بيرنز' },
    panoramic_scroll: { en: 'Pan Scroll', ar: 'تمرير بانورامي' },
    crossfade: { en: 'Crossfade', ar: 'تلاشي متقاطع' },
    parallax: { en: 'Parallax', ar: 'توازي العمق' },
    deck_presenter: { en: 'Presenter Deck', ar: 'عرض شرائح' },
  };

  return (
    <section
      tabIndex={0}
      aria-label={locale === 'ar' ? 'عرض الشرائح البانورامي' : 'Panoramic Motion Stage'}
      onKeyDown={handleKeyDown}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onMouseMove={handlePointerMove}
      onMouseLeave={() => setParallaxOffset(0)}
      className={`glass-panel relative overflow-hidden rounded-2xl focus:outline-none focus:ring-2 focus:ring-teal-400/60 ${
        compact ? 'min-h-[210px]' : 'min-h-[250px] sm:min-h-[290px]'
      } ${className}`}
    >
      {/* Background media layer with lazy loading and safe reduced-motion fallback */}
      <div
        className={`absolute inset-0 transition-transform duration-700 ${motionClass}`}
        style={{
          background: current.backdropGradient,
          transform:
            !reducedMotion && current.motionMode === 'parallax'
              ? `scale(1.04) translate3d(${parallaxOffset}px, 0, 0)`
              : undefined,
        }}
      >
        {activeMediaUrl && current.mediaType === 'video' && !reducedMotion ? (
          <video
            key={activeMediaUrl}
            src={activeMediaUrl}
            autoPlay
            muted
            loop
            playsInline
            preload="metadata"
            className="h-full w-full object-cover opacity-55"
          />
        ) : activeMediaUrl ? (
          <img
            key={activeMediaUrl}
            src={activeMediaUrl}
            alt={locale === 'ar' ? current.altAr || title : current.altEn || title}
            loading={activeIndex === 0 ? 'eager' : 'lazy'}
            className="h-full w-full object-cover opacity-55"
          />
        ) : null}
        {/* Subtle geometric depth overlay */}
        <div
          className="absolute inset-0 opacity-20"
          style={{
            backgroundImage:
              'radial-gradient(circle at 80% 25%, rgba(45, 212, 191, 0.35), transparent 45%), radial-gradient(circle at 18% 82%, rgba(56, 189, 248, 0.25), transparent 50%)',
          }}
        />
        <div className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-950/45 to-slate-950/25" />
      </div>

      {/* Foreground content */}
      <div className="relative z-10 flex h-full min-h-[230px] flex-col justify-between gap-4 p-5 sm:p-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium text-teal-200/90">
            <span className="inline-flex items-center gap-1.5 rounded-md border border-teal-400/25 bg-slate-950/50 px-2 py-0.5">
              <SlidersHorizontal className="h-3 w-3" />
              {locale === 'ar'
                ? motionLabelMap[current.motionMode].ar
                : motionLabelMap[current.motionMode].en}
            </span>
            {current.mediaType === 'pptx' && (
              <span className="rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-0.5 text-amber-200">
                PPTX
              </span>
            )}
            {reducedMotion && (
              <span className="rounded-md border border-slate-500/40 bg-slate-900/70 px-2 py-0.5 text-slate-300">
                {locale === 'ar' ? 'حركة مخفضة' : 'Reduced motion'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {hasDeckFrames && (
              <button
                type="button"
                onClick={() => setShowNotes((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-slate-950/60 px-2 py-1 text-[11px] text-slate-200 transition hover:bg-slate-900"
                title={locale === 'ar' ? 'ملاحظات المتحدث' : 'Speaker notes'}
              >
                <FileText className="h-3 w-3" />
                <span className="hidden sm:inline">
                  {locale === 'ar' ? 'ملاحظات' : 'Notes'}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setSpeed((s) => (s === 1 ? 1.5 : s === 1.5 ? 0.75 : 1))}
              className="tabular-nums rounded-md border border-white/15 bg-slate-950/60 px-2 py-1 text-[11px] text-slate-200 transition hover:bg-slate-900"
              title={locale === 'ar' ? 'سرعة العرض' : 'Playback speed'}
            >
              {speed}x
            </button>
            <button
              type="button"
              onClick={() => setPlaying((p) => !p)}
              aria-label={playing ? 'Pause slideshow' : 'Play slideshow'}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/15 bg-slate-950/60 text-slate-100 transition hover:bg-slate-900"
            >
              {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        <div className="max-w-2xl space-y-2.5 text-start">
          <h2 className="text-xl font-semibold tracking-tight text-white sm:text-2xl">
            {currentFrame ? currentFrame.title : title}
          </h2>
          {currentFrame && currentFrame.bullets.length > 0 ? (
            <ul className="space-y-1 text-sm text-slate-200/95">
              {currentFrame.bullets.slice(0, 3).map((b, i) => (
                <li key={i} className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-teal-300" />
                  <span>{b}</span>
                </li>
              ))}
            </ul>
          ) : (
            caption && <p className="text-sm leading-relaxed text-slate-200/90">{caption}</p>
          )}

          {showNotes && currentFrame?.speakerNotes && (
            <div className="rounded-lg border border-white/15 bg-slate-950/70 p-2.5 text-xs text-slate-300">
              <strong className="me-1 text-teal-300">
                {locale === 'ar' ? 'ملاحظات المتحدث:' : 'Speaker notes:'}
              </strong>
              {currentFrame.speakerNotes}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {ctaLabel && safeCta.ok && safeCta.url && (
              <button
                type="button"
                onClick={() => {
                  if (onCtaClick) {
                    onCtaClick(safeCta.url);
                  } else if (safeCta.url.startsWith('#')) {
                    document.querySelector(safeCta.url)?.scrollIntoView({ behavior: 'smooth' });
                  }
                }}
                className="rounded-lg px-3.5 py-1.5 text-xs font-semibold text-white transition hover:opacity-90"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                {ctaLabel}
              </button>
            )}
            {hasDeckFrames && current.slides.length > 1 && (
              <div className="flex items-center gap-1 text-[11px] text-slate-300">
                {current.slides.map((f, idx) => (
                  <button
                    key={f.index}
                    type="button"
                    onClick={() => setSubFrameIndex(idx)}
                    className={`rounded border px-1.5 py-0.5 tabular-nums transition ${
                      idx === subFrameIndex % current.slides.length
                        ? 'border-teal-300/60 bg-teal-500/25 text-white'
                        : 'border-white/15 bg-slate-950/50 text-slate-300 hover:bg-slate-900'
                    }`}
                  >
                    {idx + 1}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Bottom navigation bar */}
        {visibleSlides.length > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-1.5 min-w-0">
              {visibleSlides.map((slide, idx) => (
                <button
                  key={slide.id}
                  type="button"
                  onClick={() => {
                    setActiveIndex(idx);
                    setSubFrameIndex(0);
                  }}
                  aria-label={`${locale === 'ar' ? 'شريحة' : 'Slide'} ${idx + 1}`}
                  className={`h-1.5 rounded-full transition-all shrink-0 ${
                    idx === activeIndex ? 'w-7 bg-teal-300' : 'w-2 bg-white/30 hover:bg-white/55'
                  }`}
                />
              ))}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <span className="dir-ltr tabular-nums text-[11px] text-slate-300 px-1">
                {activeIndex + 1} / {visibleSlides.length}
              </span>
              <button
                type="button"
                onClick={goPrev}
                aria-label={locale === 'ar' ? 'الشريحة السابقة' : 'Previous slide'}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/15 bg-slate-950/60 text-slate-100 transition hover:bg-slate-900"
              >
                <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
              </button>
              <button
                type="button"
                onClick={goNext}
                aria-label={locale === 'ar' ? 'الشريحة التالية' : 'Next slide'}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/15 bg-slate-950/60 text-slate-100 transition hover:bg-slate-900"
              >
                <ChevronRight className="h-4 w-4 rtl:rotate-180" />
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
