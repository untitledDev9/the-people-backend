const upper = (s: string) => s.charAt(0).toLocaleUpperCase() + s.slice(1);

/** One run of letters. All-lower, all-caps and cAPS-lOCK are evened out; "McDonald" is left alone. */
function formatPart(part: string) {
  const lower = part.toLocaleLowerCase();
  const rest = part.slice(1);
  const uneven = part === lower || part === part.toLocaleUpperCase() || (part[0] === lower[0] && rest !== lower.slice(1));
  return upper(uneven ? lower : part);
}

/**
 * Writes every name the same way however it was typed: "adeshola" and "ADESHOLA" both become
 * "Adeshola", "mary-jane o'brien" becomes "Mary-Jane O'Brien".
 */
export function formatName(name: string) {
  return name
    .trim()
    .replace(/\s+/g, " ")
    .split(/([ \-.(]|(?<=(?:^|[ \-])[A-Za-z]['’]))/)
    .map((part) => (part ? formatPart(part) : ""))
    .join("");
}
