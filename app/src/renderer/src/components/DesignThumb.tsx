// Превью макета (первый фрейм): рисует окно, кэш — в main по времени изменения файла. Грузится, когда видно в списке.
import { useEffect, useRef, useState } from 'react';
import { FileImage } from 'lucide-react';
import { bridge } from '../lib/api';

export function DesignThumb({ file }: { file: string }) {
  const el = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const node = el.current;
    if (!node) return;
    let alive = true;
    let made: string | null = null;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      void bridge.design
        .thumb(file)
        .then((data) => {
          if (!alive || !data) return;
          made = URL.createObjectURL(new Blob([data as BlobPart], { type: 'image/png' }));
          setUrl(made);
        })
        .catch(() => {});
    });
    io.observe(node);
    return () => {
      alive = false;
      io.disconnect();
      if (made) URL.revokeObjectURL(made);
    };
  }, [file]);
  return (
    <span className="design-thumb" ref={el}>
      {url ? <img src={url} alt="" draggable={false} /> : <FileImage size={16} />}
    </span>
  );
}
