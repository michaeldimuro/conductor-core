import { useEffect, useState } from 'react';

/** Whether a media query matches, following it as the window changes. */
export function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** Phone-sized screens: the layout the app uses below 900px. */
export const usePhone = () => useMedia('(max-width: 899px)');
