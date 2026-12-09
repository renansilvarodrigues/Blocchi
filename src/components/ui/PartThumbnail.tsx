import React, { useEffect, useRef, useState } from 'react';
import { Box } from 'lucide-react';
import {
  cancelPartThumbnail,
  getCachedPartThumbnail,
  requestPartThumbnail,
} from '../../ldraw/partThumbnailRenderer';

interface PartThumbnailProps {
  partId: string;
  partName: string;
  activeColorCode: number;
  className?: string;
  isActive?: boolean;
  priority?: number;
  requestEpoch?: number;
}

export const PartThumbnail: React.FC<PartThumbnailProps> = ({
  partId,
  partName,
  activeColorCode,
  className = 'w-11 h-11',
  isActive = true,
  priority = 0,
  requestEpoch = 0,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const priorityRef = useRef(priority);
  const [isVisible, setIsVisible] = useState(
    () => typeof IntersectionObserver === 'undefined'
  );
  const requestKey = `${activeColorCode}:${partId}`;
  const [state, setState] = useState(() => ({
    key: requestKey,
    thumbnail: getCachedPartThumbnail(partId, activeColorCode) ?? null,
    failed: false,
  }));

  const isCurrentRequest = state.key === requestKey;
  const cachedThumbnail = getCachedPartThumbnail(partId, activeColorCode);
  const thumbnail = isCurrentRequest
    ? state.thumbnail
    : cachedThumbnail ?? null;
  const hasFailed = isCurrentRequest ? state.failed : false;

  useEffect(() => {
    priorityRef.current = priority;
  }, [priority]);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;

    if (typeof IntersectionObserver === 'undefined') {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setIsVisible(visible);
      },
      { root: null, rootMargin: '96px 0px', threshold: 0.01 }
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isActive || !isVisible || hasFailed) return;

    let isCurrent = true;

    requestPartThumbnail(partId, activeColorCode, {
      priority: priorityRef.current,
    }).then((dataUrl) => {
      if (!isCurrent) return;
      setState({ key: requestKey, thumbnail: dataUrl, failed: !dataUrl });
    });

    return () => {
      isCurrent = false;
      cancelPartThumbnail(partId, activeColorCode);
    };
  }, [
    isActive,
    isVisible,
    hasFailed,
    partId,
    activeColorCode,
    requestKey,
    requestEpoch,
  ]);

  return (
    <div
      ref={containerRef}
      className={`relative overflow-hidden rounded-md border border-[#3b3b46] bg-gradient-to-b from-[#34343e] to-[#232329] shadow-inner shrink-0 ${className}`}
      aria-busy={!thumbnail && !hasFailed}
      title={`Miniatura 3D — ${partName}`}
    >
      {thumbnail ? (
        <img
          src={thumbnail}
          alt={`Miniatura 3D da peça ${partName}`}
          className="w-full h-full object-contain p-0.5 select-none"
          draggable={false}
          loading="lazy"
          decoding="async"
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          <Box
            size={14}
            className={
              hasFailed
                ? 'text-zinc-600'
                : 'text-zinc-500 opacity-60 animate-pulse'
            }
          />
        </div>
      )}
    </div>
  );
};
