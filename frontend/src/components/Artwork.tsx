/** @jsxImportSource preact */
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";

import { getJson } from "../lib/api";

const RESOLVABLE_URI = /^spotify:(playlist|album|artist|track):[A-Za-z0-9]{22}$/;
const RETRY_MS = 5 * 60_000;
// undefined = Spotify could not answer right now; such results are not remembered.
const lookups = new Map<string, Promise<string | null | undefined>>();

function lookupArtwork(uri: string): Promise<string | null | undefined> {
  let lookup = lookups.get(uri);
  if (!lookup) {
    lookup = getJson<{ image_url: string | null }>(`/api/artwork?uri=${encodeURIComponent(uri)}`)
      .then((result) => {
        if (!result.body?.success) {
          lookups.delete(uri);
          return undefined;
        }
        return result.body?.data?.image_url ?? null;
      })
      .catch(() => {
        lookups.delete(uri);
        return undefined;
      });
    lookups.set(uri, lookup);
  }
  return lookup;
}

export function normalizeImageUrl(candidate: string | null | undefined): string | null {
  if (typeof candidate !== "string" || !candidate.trim()) {
    return null;
  }
  try {
    const parsed = new URL(candidate, window.location.origin);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

interface ArtworkProps {
  src?: string | null;
  /** When set, a missing or expired image is looked up from Spotify via this URI. */
  uri?: string;
  class: string;
  eager?: boolean;
  fallback: ComponentChildren;
}

/** Original Spotify cover; the placeholder only shows when Spotify has none. */
export function Artwork({ src, uri, class: className, eager = false, fallback }: ArtworkProps) {
  const given = normalizeImageUrl(src);
  const [failed, setFailed] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [resolved, setResolved] = useState<{ uri: string; url: string | null } | null>(null);
  const usable = given && !failed.includes(given) ? given : null;
  const needsLookup = !usable && Boolean(uri && RESOLVABLE_URI.test(uri));

  useEffect(() => {
    if (!needsLookup || !uri) {
      return;
    }
    let cancelled = false;
    let retryTimer: number | undefined;
    void lookupArtwork(uri).then((url) => {
      if (cancelled) {
        return;
      }
      if (url === undefined) {
        retryTimer = window.setTimeout(() => setAttempt((current) => current + 1), RETRY_MS);
      } else {
        setResolved({ uri, url: normalizeImageUrl(url) });
      }
    });
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
    };
  }, [needsLookup, uri, attempt]);

  const lookedUp = needsLookup && resolved?.uri === uri ? resolved?.url : null;
  const looked = lookedUp && !failed.includes(lookedUp) ? lookedUp : null;
  const image = usable || looked;
  if (!image) {
    return <Fallback class={className}>{fallback}</Fallback>;
  }
  return (
    <img
      class={className}
      src={image}
      alt=""
      loading={eager ? "eager" : "lazy"}
      referrerPolicy="no-referrer"
      onError={() => setFailed((current) => [...current, image])}
    />
  );
}

function Fallback({ class: className, children }: { class: string; children: ComponentChildren }) {
  return (
    <span class={`${className} artwork-fallback`} aria-hidden="true">
      {children}
    </span>
  );
}
