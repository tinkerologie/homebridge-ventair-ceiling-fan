const MAX_LOG_LABEL_LENGTH = 40;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;

function trimTrailingUnpairedPercent(text: string): string {
  let trailingPercents = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === '%'; i--) {
    trailingPercents++;
  }
  return trailingPercents % 2 === 1 ? text.slice(0, -1) : text;
}

/**
 * Sanitise an operator-supplied Fan label before placing it into a log message or
 * format string. Strips control characters (including newlines that could forge extra
 * log lines), escapes `%` as `%%` so `util.format` tokens cannot swallow trailing
 * arguments, and bounds length to 40 characters. Falls back to a redacted 6-character
 * suffix of `fallbackId` (never the full Tuya device ID), or `'unknown'` when neither
 * is usable.
 */
export function sanitizeLogLabel(label: string | undefined, fallbackId?: string): string {
  const cleaned = trimTrailingUnpairedPercent(
    (label ?? '')
      .replace(CONTROL_CHARS_RE, ' ')
      .replace(/%/g, '%%')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_LOG_LABEL_LENGTH),
  ).trim();

  if (cleaned.length > 0) {
    return cleaned;
  }

  if (fallbackId) {
    const suffix = fallbackId
      .replace(CONTROL_CHARS_RE, '')
      .slice(-6)
      .replace(/%/g, '%%');
    if (suffix.length > 0) {
      return `\u2026${suffix}`;
    }
  }

  return 'unknown';
}
