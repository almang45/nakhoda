import type { Space } from "@nakhoda/shared";

interface Props {
  spaces: Space[];
  /** Space id; "" is "No space". */
  value: string;
  onChange: (spaceId: string) => void;
  className?: string;
  id?: string;
  ariaLabel?: string;
  /** Adds a choice above the others, with the value AUTO_SPACE. */
  auto?: string;
}

export const AUTO_SPACE = "auto";

/** The picked space, or "No space" once it was deleted, which is also what the select then shows. */
export const knownSpace = (spaces: Space[], id: string): string => (spaces.some((s) => s.id === id) ? id : "");

export function SpaceSelect({ spaces, value, onChange, className, id, ariaLabel, auto }: Readonly<Props>) {
  if (spaces.length === 0) return null;
  return (
    <select id={id} aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} className={className}>
      {auto && <option value={AUTO_SPACE}>{auto}</option>}
      <option value="">No space</option>
      {spaces.map((sp) => (
        <option key={sp.id} value={sp.id}>
          {sp.name}
          {sp.account ? ` (claude: ${sp.account})` : ""}
        </option>
      ))}
    </select>
  );
}
