import { useEffect, useState } from "react";
import type { CrewMember } from "@nakhoda/shared";
import { api } from "../api";

const SIZES = {
  16: "h-4 w-4 text-[9px]",
  24: "h-6 w-6 text-[11px]",
  32: "h-8 w-8 text-xs",
  48: "h-12 w-12 text-lg",
};

/** The last picture read per member: one face is shown in many places at once. */
const pictures = new Map<string, { version: string; url: Promise<string> }>();

function pictureUrl(id: string, version: string): Promise<string> {
  const known = pictures.get(id);
  if (known?.version === version) return known.url;
  const entry = { version, url: api.getCrewAvatar(id) };
  pictures.set(id, entry);
  // Read again the next time it is shown.
  entry.url.catch(() => {
    if (pictures.get(id) === entry) pictures.delete(id);
  });
  return entry.url;
}

interface Props {
  member: Pick<CrewMember, "id" | "name" | "avatarColor" | "avatar" | "avatarVersion">;
  size: keyof typeof SIZES;
}

/** A crew member's picture; the initial on their colour without one, while it loads and when it cannot be shown. */
export function CrewAvatar({ member, size }: Readonly<Props>) {
  const { id, name } = member;
  const version = member.avatar ? (member.avatarVersion ?? "") : null;
  const [picture, setPicture] = useState<{ key: string; url: string } | null>(null);
  const key = `${id}:${version}`;

  useEffect(() => {
    if (version === null) return;
    let live = true;
    pictureUrl(id, version).then(
      (url) => live && setPicture({ key, url }),
      (err: unknown) => console.warn("[nakhoda] crew picture not loaded", err)
    );
    return () => {
      live = false;
    };
  }, [id, version, key]);

  const shape = `${SIZES[size]} shrink-0 rounded-full`;
  if (version !== null && picture?.key === key && picture.url) {
    return (
      <img
        src={picture.url}
        alt={name}
        title={name}
        onError={() => setPicture({ key, url: "" })}
        className={`${shape} object-cover [image-rendering:pixelated]`}
      />
    );
  }
  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      className={`${shape} flex items-center justify-center font-bold text-white`}
      style={{ backgroundColor: member.avatarColor }}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
