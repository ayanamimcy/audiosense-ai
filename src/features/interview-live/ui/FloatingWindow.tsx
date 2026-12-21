import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface DocumentPictureInPicture {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

const api = () => (window as { documentPictureInPicture?: DocumentPictureInPicture }).documentPictureInPicture;

export const canFloat = () => !!api();

/** Opens an always-on-top window that shares this page's styles. Must be called from a click. */
export async function openFloatingWindow(title: string, onClosed: () => void) {
  const floating = await api()!.requestWindow({ width: 440, height: 620 });
  for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style')) {
    floating.document.head.append(floating.document.importNode(node, true));
  }
  floating.document.title = title;
  floating.document.documentElement.lang = document.documentElement.lang;
  floating.addEventListener('pagehide', onClosed, { once: true });
  return floating;
}

export function FloatingWindow({ target, children }: { target: Window; children: ReactNode }) {
  return createPortal(children, target.document.body);
}
